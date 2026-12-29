export class PlayStoreError extends Error {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code]
     * @param {number} [options.statusCode]
     * @param {boolean} [options.retryable]
     * @param {Record<string, any>} [options.details]
     * @param {unknown} [options.cause]
     */
    constructor(message, options = {}) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = this.constructor.name;
        this.code = options.code ?? 'PLAY_STORE_ERROR';
        this.statusCode = options.statusCode ?? 500;
        this.retryable = options.retryable;
        this.details = options.details;
    }

    toJSON() {
        const body = {
            error: {
                code: this.code,
                status: this.statusCode,
                message: this.message,
            },
        };
        if (this.details !== undefined) {
            body.error.details = this.details;
        }
        return body;
    }
}

export class ValidationError extends PlayStoreError {
    constructor(message, details) {
        super(message, { code: 'VALIDATION_ERROR', statusCode: 400, retryable: false, details });
    }
}

export class SecurityError extends PlayStoreError {
    constructor(message, details) {
        super(message, { code: 'SECURITY_ERROR', statusCode: 400, retryable: false, details });
    }
}

export class AuthError extends PlayStoreError {
    constructor(message, details) {
        super(message, { code: 'UNAUTHORIZED', statusCode: 401, retryable: false, details });
    }
}

export class PaymentRequiredError extends PlayStoreError {
    constructor(message, details) {
        super(message, { code: 'CHARGE_LIMIT_REACHED', statusCode: 402, retryable: false, details });
    }
}

export class NotFoundError extends PlayStoreError {
    constructor(message, details) {
        super(message, { code: 'NOT_FOUND', statusCode: 404, retryable: false, details });
    }
}

export class PayloadTooLargeError extends PlayStoreError {
    constructor(message, details) {
        super(message, { code: 'PAYLOAD_TOO_LARGE', statusCode: 413, retryable: false, details });
    }
}

export class RateLimitError extends PlayStoreError {
    constructor(message, details) {
        super(message, { code: 'RATE_LIMITED', statusCode: 429, retryable: true, details });
    }
}

export class UpstreamError extends PlayStoreError {
    constructor(message, details, opts = {}) {
        super(message, {
            code: 'UPSTREAM_ERROR',
            statusCode: 502,
            retryable: opts.retryable ?? true,
            details,
            cause: opts.cause,
        });
    }
}

export class BillingError extends PlayStoreError {
    constructor(message, details) {
        super(message, { code: 'BILLING_ERROR', statusCode: 503, retryable: true, details });
    }
}
