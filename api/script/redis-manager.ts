// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as assert from "assert";
import * as redis from "redis";

export const DEPLOYMENT_SUCCEEDED = "DeploymentSucceeded";
export const DEPLOYMENT_FAILED = "DeploymentFailed";
export const ACTIVE = "Active";
export const DOWNLOADED = "Downloaded";

export interface CacheableResponse {
  statusCode: number;
  body: any;
}

export interface DeploymentMetrics {
  [labelStatus: string]: number;
}

export interface DailyDeploymentMetrics {
  date: string; // YYYY-MM-DD (UTC)
  metrics: DeploymentMetrics;
}

// Per-day counters are kept this long; the totals (DeploymentMetrics) are kept forever as before.
export const DAILY_METRICS_RETENTION_DAYS = 35;

export namespace Utilities {
  export function isValidDeploymentStatus(status: string): boolean {
    return status === DEPLOYMENT_SUCCEEDED || status === DEPLOYMENT_FAILED || status === DOWNLOADED;
  }

  export function getLabelStatusField(label: string, status: string): string {
    if (isValidDeploymentStatus(status)) {
      return label + ":" + status;
    } else {
      return null;
    }
  }

  export function getLabelActiveCountField(label: string): string {
    if (label) {
      return label + ":" + ACTIVE;
    } else {
      return null;
    }
  }

  export function getDeploymentKeyHash(deploymentKey: string): string {
    return "deploymentKey:" + deploymentKey;
  }

  export function getCacheGenerationKey(expiryKey: string): string {
    return "cacheGeneration:" + expiryKey;
  }

  // Per-day copy of the label status counters, e.g. "deploymentKeyLabelsDaily:<key>:2026-12-12".
  export function getDeploymentKeyLabelsDailyHash(deploymentKey: string, date: string): string {
    return "deploymentKeyLabelsDaily:" + deploymentKey + ":" + date;
  }

  export function getUtcDate(time: number = Date.now()): string {
    return new Date(time).toISOString().slice(0, 10);
  }

  export function getDeploymentKeyLabelsHash(deploymentKey: string): string {
    return "deploymentKeyLabels:" + deploymentKey;
  }

  export function getDeploymentKeyClientsHash(deploymentKey: string): string {
    return "deploymentKeyClients:" + deploymentKey;
  }
}

class PromisifiedRedisClient {
  // An incomplete set of promisified versions of the original redis methods
  public del: (...key: string[]) => Promise<number> = null;
  public execBatch: (redisBatchClient: any) => Promise<any[]> = null;
  public eval: (...args: any[]) => Promise<any> = null;
  public exists: (...key: string[]) => Promise<number> = null;
  public expire: (key: string, seconds: number) => Promise<number> = null;
  public get: (key: string) => Promise<string> = null;
  public hdel: (key: string, field: string) => Promise<number> = null;
  public hget: (key: string, field: string) => Promise<string> = null;
  public hgetall: (key: string) => Promise<any> = null;
  public hincrby: (key: string, field: string, value: number) => Promise<number> = null;
  public hset: (key: string, field: string, value: string) => Promise<number> = null;
  public incr: (key: string) => Promise<number> = null;
  public ping: (payload?: any) => Promise<any> = null;
  public quit: () => Promise<void> = null;
  public select: (databaseNumber: number) => Promise<void> = null;
  public set: (key: string, value: string) => Promise<void> = null;

  constructor(redisClient: redis.RedisClient) {
    this.execBatch = (redisBatchClient: any) => {
      return new Promise((resolve, reject) => {
        redisBatchClient.exec((err: Error, result: any[]) => {
          if (err) reject(err);
          else resolve(result);
        });
      });
    };

    for (const functionName in this) {
      if (this.hasOwnProperty(functionName) && (<any>this)[functionName] === null) {
        const originalFunction = (<any>redisClient)[functionName];
        assert(!!originalFunction, "Binding a function that does not exist: " + functionName);
        (<any>this)[functionName] = (...args: any[]) => {
          return new Promise((resolve, reject) => {
            originalFunction.call(redisClient, ...args, (err: Error, result: any) => {
              if (err) reject(err);
              else resolve(result);
            });
          });
        };
      }
    }
  }
}

export class RedisManager {
  private static DEFAULT_EXPIRY: number = 3600; // one hour, specified in seconds
  private static METRICS_DB: number = 1;

  // KEYS[1]: cache hash, KEYS[2]: generation key
  // ARGV[1]: url, ARGV[2]: response, ARGV[3]: expected generation ("" = don't check), ARGV[4]: expiry in seconds
  private static SET_CACHED_RESPONSE_SCRIPT: string = `
    if ARGV[3] ~= "" and (redis.call("GET", KEYS[2]) or "0") ~= ARGV[3] then
      return 0
    end
    redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
    if redis.call("TTL", KEYS[1]) < 0 then
      redis.call("EXPIRE", KEYS[1], ARGV[4])
    end
    return 1`;

  private _opsClient: redis.RedisClient;
  private _promisifiedOpsClient: PromisifiedRedisClient;
  private _metricsClient: redis.RedisClient;
  private _promisifiedMetricsClient: PromisifiedRedisClient;
  private _setupMetricsClientPromise: Promise<void>;

  constructor() {
    if (process.env.REDIS_HOST && process.env.REDIS_PORT) {
      const redisConfig = {
        host: process.env.REDIS_HOST,
        port: process.env.REDIS_PORT,
        auth_pass: process.env.REDIS_KEY,
        tls: {
          // Note: Node defaults CA's to those trusted by Mozilla
          rejectUnauthorized: true,
        },
      };
      this._opsClient = redis.createClient(redisConfig);
      this._metricsClient = redis.createClient(redisConfig);
      this._opsClient.on("error", (err: Error) => {
        console.error(err);
      });

      this._metricsClient.on("error", (err: Error) => {
        console.error(err);
      });

      this._promisifiedOpsClient = new PromisifiedRedisClient(this._opsClient);
      this._promisifiedMetricsClient = new PromisifiedRedisClient(this._metricsClient);
      this._setupMetricsClientPromise = this._promisifiedMetricsClient
        .select(RedisManager.METRICS_DB)
        .then(() => this._promisifiedMetricsClient.set("health", "health"));
    } else {
      console.warn("No REDIS_HOST or REDIS_PORT environment variable configured.");
    }
  }

  public get isEnabled(): boolean {
    return !!this._opsClient && !!this._metricsClient;
  }

  public checkHealth(): Promise<void> {
    if (!this.isEnabled) {
      return Promise.reject("Redis manager is not enabled");
    }

    return Promise.all([this._promisifiedOpsClient.ping(), this._promisifiedMetricsClient.ping()]).then(() => {});
  }

  /**
   * Get a response from cache if possible, otherwise return null.
   * @param expiryKey: An identifier to get cached response if not expired
   * @param url: The url of the request to cache
   * @return The object of type CacheableResponse
   */
  public getCachedResponse(expiryKey: string, url: string): Promise<CacheableResponse> {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    return this._promisifiedOpsClient.hget(expiryKey, url).then((serializedResponse: string): Promise<CacheableResponse> => {
      if (serializedResponse) {
        const response = <CacheableResponse>JSON.parse(serializedResponse);
        return Promise.resolve(response);
      } else {
        return Promise.resolve(null);
      }
    });
  }

  /**
   * Get the current cache generation for an expiryKey. Read it before building a
   * response from storage and pass it to setCachedResponse, so that a response
   * built before an invalidation is not written back into the cache.
   * @return The generation, or null if the cache is disabled
   */
  public getCacheGeneration(expiryKey: string): Promise<string> {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    return this._promisifiedOpsClient
      .get(Utilities.getCacheGenerationKey(expiryKey))
      .then((generation: string) => generation || "0");
  }

  /**
   * Set a response in redis cache for given expiryKey and url.
   * The write and the expiry are done atomically in one script, so the cache hash can
   * never be left without a TTL. When a generation is given, the write is skipped if the
   * cache was invalidated after that generation was read.
   * @param expiryKey: An identifier that you can later use to expire the cached response
   * @param url: The url of the request to cache
   * @param response: The response to cache
   * @param generation: The value getCacheGeneration returned before the response was built
   */
  public setCachedResponse(expiryKey: string, url: string, response: CacheableResponse, generation?: string): Promise<void> {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    const serializedResponse: string = JSON.stringify(response);
    return this._promisifiedOpsClient
      .eval(
        RedisManager.SET_CACHED_RESPONSE_SCRIPT,
        2,
        expiryKey,
        Utilities.getCacheGenerationKey(expiryKey),
        url,
        serializedResponse,
        generation || "",
        RedisManager.DEFAULT_EXPIRY
      )
      .then(() => {});
  }

  // Atomically increments the status field for the deployment by 1,
  // or 1 by default. If the field does not exist, it will be created with the value of 1.
  public incrementLabelStatusCount(deploymentKey: string, label: string, status: string): Promise<void> {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    const hash: string = Utilities.getDeploymentKeyLabelsHash(deploymentKey);
    const field: string = Utilities.getLabelStatusField(label, status);

    return this._setupMetricsClientPromise
      .then(() => {
        const batchClient: any = (<any>this._metricsClient).batch();
        batchClient.hincrby(hash, field, 1);
        this.addDailyIncrement(batchClient, deploymentKey, field, 1);
        return this._promisifiedMetricsClient.execBatch(batchClient);
      })
      .then(() => {});
  }

  public clearMetricsForDeploymentKey(deploymentKey: string): Promise<void> {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    // The per-day hashes go too: labels restart at v1 after a clear, and old daily counts
    // would otherwise be reported under the new releases' labels until they expire.
    const dailyHashes: string[] = [];
    for (let i = 0; i <= DAILY_METRICS_RETENTION_DAYS; i++) {
      dailyHashes.push(
        Utilities.getDeploymentKeyLabelsDailyHash(deploymentKey, Utilities.getUtcDate(Date.now() - i * 24 * 60 * 60 * 1000))
      );
    }

    return this._setupMetricsClientPromise
      .then(() =>
        this._promisifiedMetricsClient.del(
          Utilities.getDeploymentKeyLabelsHash(deploymentKey),
          Utilities.getDeploymentKeyClientsHash(deploymentKey),
          ...dailyHashes
        )
      )
      .then(() => {});
  }

  // Promised return value will look something like
  // { "v1:DeploymentSucceeded": 123, "v1:DeploymentFailed": 4, "v1:Active": 123 ... }
  public getMetricsWithDeploymentKey(deploymentKey: string): Promise<DeploymentMetrics> {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    return this._setupMetricsClientPromise
      .then(() => this._promisifiedMetricsClient.hgetall(Utilities.getDeploymentKeyLabelsHash(deploymentKey)))
      .then((metrics) => {
        // Redis returns numerical values as strings, handle parsing here.
        if (metrics) {
          Object.keys(metrics).forEach((metricField) => {
            if (!isNaN(metrics[metricField])) {
              metrics[metricField] = +metrics[metricField];
            }
          });
        }

        return <DeploymentMetrics>metrics;
      });
  }

  public recordUpdate(currentDeploymentKey: string, currentLabel: string, previousDeploymentKey?: string, previousLabel?: string) {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    return this._setupMetricsClientPromise
      .then(() => {
        const batchClient: any = (<any>this._metricsClient).batch();
        const currentDeploymentKeyLabelsHash: string = Utilities.getDeploymentKeyLabelsHash(currentDeploymentKey);
        const currentLabelActiveField: string = Utilities.getLabelActiveCountField(currentLabel);
        const currentLabelDeploymentSucceededField: string = Utilities.getLabelStatusField(currentLabel, DEPLOYMENT_SUCCEEDED);
        batchClient.hincrby(currentDeploymentKeyLabelsHash, currentLabelActiveField, /* incrementBy */ 1);
        batchClient.hincrby(currentDeploymentKeyLabelsHash, currentLabelDeploymentSucceededField, /* incrementBy */ 1);
        this.addDailyIncrement(batchClient, currentDeploymentKey, currentLabelDeploymentSucceededField, 1);

        if (previousDeploymentKey && previousLabel) {
          const previousDeploymentKeyLabelsHash: string = Utilities.getDeploymentKeyLabelsHash(previousDeploymentKey);
          const previousLabelActiveField: string = Utilities.getLabelActiveCountField(previousLabel);
          batchClient.hincrby(previousDeploymentKeyLabelsHash, previousLabelActiveField, /* incrementBy */ -1);
        }

        return this._promisifiedMetricsClient.execBatch(batchClient);
      })
      .then(() => {});
  }

  // Adds a per-day counter increment (with its expiry) to a batch.
  private addDailyIncrement(batchClient: any, deploymentKey: string, field: string, incrementBy: number): void {
    if (!field) {
      return;
    }

    const dailyHash: string = Utilities.getDeploymentKeyLabelsDailyHash(deploymentKey, Utilities.getUtcDate());
    batchClient.hincrby(dailyHash, field, incrementBy);
    batchClient.expire(dailyHash, DAILY_METRICS_RETENTION_DAYS * 24 * 60 * 60);
  }

  /** Per-day label status counters for the last `days` days (UTC), oldest first. */
  public getDailyMetrics(deploymentKey: string, days: number): Promise<DailyDeploymentMetrics[]> {
    if (!this.isEnabled) {
      return Promise.resolve([]);
    }

    const dates: string[] = [];
    for (let i = days - 1; i >= 0; i--) {
      dates.push(Utilities.getUtcDate(Date.now() - i * 24 * 60 * 60 * 1000));
    }

    return this._setupMetricsClientPromise
      .then(() => {
        const batchClient: any = (<any>this._metricsClient).batch();
        dates.forEach((date: string) => batchClient.hgetall(Utilities.getDeploymentKeyLabelsDailyHash(deploymentKey, date)));
        return this._promisifiedMetricsClient.execBatch(batchClient);
      })
      .then((results: any[]) =>
        dates.map((date: string, index: number) => {
          const metrics: DeploymentMetrics = {};
          const raw: any = results[index] || {};
          Object.keys(raw).forEach((field: string) => {
            metrics[field] = parseInt(raw[field], 10) || 0;
          });
          return { date, metrics };
        })
      );
  }

  public removeDeploymentKeyClientActiveLabel(deploymentKey: string, clientUniqueId: string) {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    return this._setupMetricsClientPromise
      .then(() => {
        const deploymentKeyClientsHash: string = Utilities.getDeploymentKeyClientsHash(deploymentKey);
        return this._promisifiedMetricsClient.hdel(deploymentKeyClientsHash, clientUniqueId);
      })
      .then(() => {});
  }

  public invalidateCache(expiryKey: string): Promise<void> {
    if (!this.isEnabled) return Promise.resolve(null);

    // Bump the generation before deleting, so that an update check that read storage
    // before this point cannot write its stale response back into the cache.
    return this._promisifiedOpsClient
      .incr(Utilities.getCacheGenerationKey(expiryKey))
      .then(() => this._promisifiedOpsClient.del(expiryKey))
      .then(() => {});
  }

  // For unit tests only
  public close(): Promise<void> {
    const promiseChain: Promise<void> = Promise.resolve(null);
    if (!this._opsClient && !this._metricsClient) return promiseChain;

    return promiseChain
      .then(() => this._opsClient && this._promisifiedOpsClient.quit())
      .then(() => this._metricsClient && this._promisifiedMetricsClient.quit())
      .then(() => null);
  }

  /* deprecated */
  public getCurrentActiveLabel(deploymentKey: string, clientUniqueId: string): Promise<string> {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    return this._setupMetricsClientPromise.then(() =>
      this._promisifiedMetricsClient.hget(Utilities.getDeploymentKeyClientsHash(deploymentKey), clientUniqueId)
    );
  }

  /* deprecated */
  public updateActiveAppForClient(deploymentKey: string, clientUniqueId: string, toLabel: string, fromLabel?: string): Promise<void> {
    if (!this.isEnabled) {
      return Promise.resolve(null);
    }

    return this._setupMetricsClientPromise
      .then(() => {
        const batchClient: any = (<any>this._metricsClient).batch();
        const deploymentKeyLabelsHash: string = Utilities.getDeploymentKeyLabelsHash(deploymentKey);
        const deploymentKeyClientsHash: string = Utilities.getDeploymentKeyClientsHash(deploymentKey);
        const toLabelActiveField: string = Utilities.getLabelActiveCountField(toLabel);

        batchClient.hset(deploymentKeyClientsHash, clientUniqueId, toLabel);
        batchClient.hincrby(deploymentKeyLabelsHash, toLabelActiveField, /* incrementBy */ 1);
        if (fromLabel) {
          const fromLabelActiveField: string = Utilities.getLabelActiveCountField(fromLabel);
          batchClient.hincrby(deploymentKeyLabelsHash, fromLabelActiveField, /* incrementBy */ -1);
        }

        return this._promisifiedMetricsClient.execBatch(batchClient);
      })
      .then(() => {});
  }
}
