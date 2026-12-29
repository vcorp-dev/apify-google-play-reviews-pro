#!/usr/bin/env node
import { Actor, log } from 'apify';
import { DEFAULT_STATE_STORE_NAME, SERVICE_NAME } from './config.js';
import { createBillingController } from './billing.js';
import { createHttpServer, resolveServerPort } from './http-server.js';
import { normalizePipelineInput, runGooglePlayPipeline } from './service.js';

await Actor.init();

const isStandby = process.env.APIFY_META_ORIGIN === 'STANDBY';
const billing = createBillingController({ failClosed: Actor.isAtHome() });

if (isStandby) {
    const port = resolveServerPort(process.env);
    const host = '0.0.0.0';
    const server = createHttpServer({
        isStandby: true,
        requireActorRequestId: Actor.isAtHome(),
        billing,
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve());
    });

    log.info(
        `[${SERVICE_NAME}] Standby server listening on http://${host}:${port} (GET /health, POST /v1/reviews, POST /v1/app, POST /mcp)`,
    );

    const shutdown = () => {
        server.close(() => {
            Actor.exit().catch(() => process.exit(0));
        });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
} else {
    let stateStore = null;
    let stateKey = null;
    let latestState = {};
    let stateDirty = false;

    async function persistStateIfDirty() {
        if (stateStore && stateKey && stateDirty) {
            stateDirty = false;
            try {
                await stateStore.setValue(stateKey, latestState);
            } catch (err) {
                log.error(`[${SERVICE_NAME}] Failed to persist stateKey "${stateKey}": ${err?.message || err}`);
            }
        }
    }

    try {
        const rawInput = (await Actor.getInput()) ?? {};
        // Validate input (including stateKey format & reserved names) BEFORE opening named KV store
        const validated = normalizePipelineInput(rawInput);

        let previousState = {};
        if (validated.stateKey) {
            stateKey = validated.stateKey;
            stateStore = await Actor.openKeyValueStore(DEFAULT_STATE_STORE_NAME);
            const loaded = await stateStore.getValue(stateKey);
            if (loaded && typeof loaded === 'object') {
                previousState = loaded;
                latestState = loaded;
            }
        }

        const result = await runGooglePlayPipeline(rawInput, {
            billing,
            previousState,
            collectRecords: false, // Streaming push keeps RAM low at 256 MB
            chargeActorStart: true,
            onReview: async (review) => {
                await Actor.pushData(review);
            },
            onStateUpdated: (updated) => {
                latestState = updated;
                stateDirty = true;
            },
        });

        await persistStateIfDirty();

        await Actor.setValue('APP_SUMMARIES', result.appSummaries);
        await Actor.setValue('RUN_SUMMARY', result.runSummary);

        log.info(`[${SERVICE_NAME}] Completed batch run`, result.runSummary);

        if (result.runSummary.chargeError) {
            await Actor.exit({ exitCode: 1, statusMessage: `Billing error: ${result.runSummary.chargeError}` });
        } else if (
            result.runSummary.appsSucceeded === 0 &&
            result.runSummary.errors.length > 0 &&
            !result.runSummary.budgetLimitReached
        ) {
            await Actor.exit({ exitCode: 1, statusMessage: result.runSummary.errors[0].message });
        } else {
            await Actor.exit();
        }
    } catch (err) {
        await persistStateIfDirty();
        log.error(`[${SERVICE_NAME}] Fatal run error: ${err?.message || err}`);
        await Actor.exit({ exitCode: 1, statusMessage: err?.message || 'Fatal Actor error' });
    }
}
