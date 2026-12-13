class RetryError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'RetryError';
    this.cause = cause;
  }
}

class RetryExecutor {
  constructor({ configStore }) {
    this.configStore = configStore;
  }

  async execute(operation, callback) {
    const config = this.configStore.loadConfig('retry').value;
    const order = Array.isArray(config.order) ? config.order : [];
    if (!order.includes(operation)) {
      throw new RetryError(`Operation is not in retry order: ${operation}`);
    }

    const maxAttempts = typeof config.maxAttempts === 'number' ? config.maxAttempts : 1;
    const retryOn = Array.isArray(config.retryOn) ? config.retryOn : [];
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await callback();
      } catch (error) {
        lastError = error;
        if (
          attempt >= maxAttempts ||
          (!retryOn.includes(error?.code) && !retryOn.includes(error?.name))
        ) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, config.backoffMs ?? 0));
      }
    }

    throw new RetryError(`Retry exhausted for ${operation}`, lastError);
  }
}

module.exports = {
  RetryExecutor,
  RetryError,
};
