import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createBillingController } from '../src/billing.js';
import { PPE_EVENTS } from '../src/config.js';

test('schema check: pay_per_event matches Rule #10 pricing and actor.json obeys limits', () => {
    const ppe = JSON.parse(fs.readFileSync(new URL('../.actor/pay_per_event.json', import.meta.url), 'utf8'));
    assert.equal(ppe['actor-start'].eventPriceUsd, 0.0005);
    assert.equal(ppe['review-record'].eventPriceUsd, 0.0001);

    const actor = JSON.parse(fs.readFileSync(new URL('../.actor/actor.json', import.meta.url), 'utf8'));
    assert.ok(actor.title.length <= 50, `title too long: ${actor.title.length}`);
    assert.ok(actor.description.length <= 280, `description too long: ${actor.description.length}`);
    assert.equal(actor.minMemoryMbytes, 256);
    assert.equal(actor.usesStandbyMode, true);
});

test('passes requestId and strictly unique idempotencyKey with ${idx} on every charge', async () => {
    const calls = [];
    const billing = createBillingController({
        isAtHomeImpl: () => true,
        chargeImpl: async (opts) => {
            calls.push(opts);
            return { chargedCount: opts.count, eventChargeLimitReached: false };
        },
    });

    await billing.charge(PPE_EVENTS.ACTOR_START, 1);
    await billing.charge(PPE_EVENTS.REVIEW_RECORD, 5);
    await billing.charge(PPE_EVENTS.REVIEW_RECORD, 3);

    assert.equal(calls.length, 3);
    const keys = new Set(calls.map((c) => c.idempotencyKey));
    assert.equal(keys.size, 3);
    assert.ok(calls[0].requestId);
    assert.match(calls[0].idempotencyKey, /:actor-start:1:1$/);
    assert.match(calls[1].idempotencyKey, /:review-record:2:5$/);
    assert.match(calls[2].idempotencyKey, /:review-record:3:3$/);
    assert.deepEqual(billing.getStats().chargedByEvent, {
        'actor-start': 1,
        'review-record': 8,
    });
});

test('serializes concurrent charges with monotonic unique idempotency indices', async () => {
    const order = [];
    const billing = createBillingController({
        isAtHomeImpl: () => true,
        chargeImpl: async (opts) => {
            order.push(`start:${opts.idempotencyKey}`);
            await new Promise((r) => setTimeout(r, 10));
            order.push(`end:${opts.idempotencyKey}`);
            return { chargedCount: opts.count, eventChargeLimitReached: false };
        },
    });

    await Promise.all([
        billing.charge(PPE_EVENTS.REVIEW_RECORD, 1),
        billing.charge(PPE_EVENTS.REVIEW_RECORD, 2),
        billing.charge(PPE_EVENTS.REVIEW_RECORD, 3),
    ]);

    assert.equal(order.length, 6);
    for (let i = 0; i < 6; i += 2) {
        assert.equal(order[i].replace('start:', ''), order[i + 1].replace('end:', ''));
    }
});

test('latches strictly on eventChargeLimitReached === true and still preserves paid final count', async () => {
    let callCount = 0;
    const billing = createBillingController({
        isAtHomeImpl: () => true,
        chargeImpl: async () => {
            callCount++;
            return { chargedCount: 1, eventChargeLimitReached: true };
        },
    });

    const first = await billing.charge(PPE_EVENTS.REVIEW_RECORD, 5);
    assert.equal(first.chargedCount, 1);
    assert.equal(first.eventChargeLimitReached, true);
    assert.equal(billing.isLimitReached(), true);

    const second = await billing.charge(PPE_EVENTS.REVIEW_RECORD, 5);
    assert.equal(second.chargedCount, 0);
    assert.equal(second.eventChargeLimitReached, true);
    assert.equal(callCount, 1);
});

test('fails closed on missing, null, NaN, negative, float, Infinity, non-numeric, or unflagged 0 chargedCount when isAtHome or failClosed', async () => {
    const badResponses = [
        {},
        { chargedCount: undefined },
        { chargedCount: null },
        { chargedCount: NaN },
        { chargedCount: '5' },
        { chargedCount: -1 },
        { chargedCount: -5 },
        { chargedCount: 1.5 },
        { chargedCount: Infinity },
        { chargedCount: 0, eventChargeLimitReached: false },
    ];
    for (const badResponse of badResponses) {
        const billing = createBillingController({
            isAtHomeImpl: () => false,
            failClosed: true,
            chargeImpl: async () => badResponse,
        });

        const res = await billing.charge(PPE_EVENTS.REVIEW_RECORD, 3);
        assert.equal(res.chargedCount, 0, `expected 0 for ${JSON.stringify(badResponse)}`);
        assert.ok(res.chargeError, `expected chargeError for ${JSON.stringify(badResponse)}`);
    }
});

test('failClosed rejects thrown billing errors even when isAtHome === false', async () => {
    const billing = createBillingController({
        isAtHomeImpl: () => false,
        failClosed: true,
        chargeImpl: async () => {
            throw new Error('forced failClosed billing outage');
        },
    });

    const res = await billing.charge(PPE_EVENTS.REVIEW_RECORD, 4);
    assert.equal(res.chargedCount, 0);
    assert.match(res.chargeError, /forced failClosed/);
});

test('forRequest isolates charge limit latching per Standby tenant', async () => {
    const billing = createBillingController({
        isAtHomeImpl: () => true,
        chargeImpl: async (opts) => {
            if (opts.requestId === 'tenant-a') {
                return { chargedCount: 0, eventChargeLimitReached: true };
            }
            return { chargedCount: opts.count, eventChargeLimitReached: false };
        },
    });

    const tenantA = billing.forRequest('tenant-a');
    const tenantB = billing.forRequest('tenant-b');

    const resA = await tenantA.charge(PPE_EVENTS.ACTOR_START, 1);
    assert.equal(resA.eventChargeLimitReached, true);
    assert.equal(tenantA.isLimitReached(), true);

    const resB = await tenantB.charge(PPE_EVENTS.ACTOR_START, 1);
    assert.equal(resB.eventChargeLimitReached, false);
    assert.equal(resB.chargedCount, 1);
    assert.equal(tenantB.isLimitReached(), false);
});

test('local runs outside Apify degrade cleanly when PPE context throws and failClosed is false', async () => {
    const billing = createBillingController({
        isAtHomeImpl: () => false,
        chargeImpl: async () => {
            throw new Error('Not running on Apify');
        },
    });

    const res = await billing.charge(PPE_EVENTS.ACTOR_START, 1);
    assert.equal(res.chargedCount, 1);
    assert.equal(res.eventChargeLimitReached, false);
});
