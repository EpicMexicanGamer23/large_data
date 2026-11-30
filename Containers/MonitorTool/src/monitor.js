const { randomUUID } = require("node:crypto");

// Constants
const COLLECTIONS = ["files", "chunks", "candidates", "clones"];
const SAMPLE_COLLECTION = "monitorSamples";
const MAX_SAMPLES_IN_API = 1000;
const MAX_STATUS_UPDATES = 200;
const STAGE_NAMES = [
  "fileIngestion",
  "chunkGeneration",
  "candidateGeneration",
  "expansion",
];

// Helper functions for creating samples and analyzing trends
function createSample({
  runId,
  sampledAt,
  counts,
  previousSample,
  metrics = {},
  stages = {},
}) {
  const timestamp = new Date(sampledAt);
  if (Number.isNaN(timestamp.getTime())) {
    throw new TypeError("sampledAt must be a valid date");
  }

  // Calculate elapsed time since the previous sample, if available
  const elapsedMs = previousSample
    ? timestamp.getTime() - new Date(previousSample.sampledAt).getTime()
    : null;
  const intervals = previousSample
    ? Object.fromEntries(COLLECTIONS.map((collection) => {
      const countBefore = Number(previousSample.counts[collection]);
      const countAfter = Number(counts[collection]);
      const delta = countAfter - countBefore;
      const validDuration = Number.isFinite(elapsedMs) && elapsedMs > 0;
      const increasing = validDuration && delta > 0;
      const decreasing = validDuration && delta < 0;

      // Calculate processing metrics for each collection based on the change in counts and elapsed time
      return [collection, {
        countBefore,
        countAfter,
        delta,
        elapsedMs,
        unitsPerSecond: increasing ? (delta * 1000) / elapsedMs : null,
        secondsPerUnit: increasing ? elapsedMs / (delta * 1000) : null,
        unitsRemoved: delta < 0 ? Math.abs(delta) : null,
        unitsRemovedPerSecond: decreasing ? (Math.abs(delta) * 1000) / elapsedMs : null,
        secondsPerRemovedUnit: decreasing ? elapsedMs / (Math.abs(delta) * 1000) : null,
      }];
    }))
    : null;

  return {
    runId,
    sampledAt: timestamp.toISOString(),
    elapsedMs,
    counts: Object.fromEntries(
      COLLECTIONS.map((collection) => [collection, Number(counts[collection])]),
    ),
    intervals,
    metrics: { ...metrics },
    stages: Object.fromEntries(
      Object.entries(stages).map(([name, stage]) => [name, { ...stage }]),
    ),
  };
}

// Calculate the coefficient of determination (R²) for a set of observations and predictions
function rSquared(observations, predictions) {
  const mean = observations.reduce((sum, value) => sum + value, 0) / observations.length;
  const total = observations.reduce((sum, value) => sum + ((value - mean) ** 2), 0);
  const residual = observations.reduce(
    (sum, value, index) => sum + ((value - predictions[index]) ** 2),
    0,
  );
  if (total === 0) {
    return residual < 1e-12 ? 1 : 0;
  }
  return Math.max(0, 1 - (residual / total));
}

// Perform a linear regression fit on a set of points and return the slope, intercept, and R² value
function linearFit(points) {
  const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length;
  const meanY = points.reduce((sum, point) => sum + point.y, 0) / points.length;
  const varianceX = points.reduce((sum, point) => sum + ((point.x - meanX) ** 2), 0);
  if (varianceX === 0) {
    return null;
  }

  const covariance = points.reduce(
    (sum, point) => sum + ((point.x - meanX) * (point.y - meanY)),
    0,
  );
  const slope = covariance / varianceX;
  const intercept = meanY - (slope * meanX);
  const predictions = points.map((point) => intercept + (slope * point.x));

  return {
    slope,
    intercept,
    rSquared: rSquared(points.map((point) => point.y), predictions),
  };
}

// Perform an exponential regression fit on a set of points and return the initial value, growth factor, slope, intercept, and R² value
function exponentialFit(points) {
  const logged = points.map((point) => ({ x: point.x, y: Math.log(point.y) }));
  const fit = linearFit(logged);
  if (!fit) {
    return null;
  }

  // Calculate predictions using the exponential model
  const predictions = points.map((point) => (
    Math.exp(Math.max(-700, Math.min(700, fit.intercept + (fit.slope * point.x))))
  ));
  return {
    initialSecondsPerUnit: Math.exp(Math.max(-700, Math.min(700, fit.intercept))),
    growthFactorPer1000Units: Math.exp(Math.max(-700, Math.min(700, fit.slope * 1000))),
    slope: fit.slope,
    intercept: fit.intercept,
    rSquared: rSquared(points.map((point) => point.y), predictions),
  };
}

// Analyze trends in the samples for each collection and return a summary of the points, classification, and regression fits
function analyzeTrends(samples) {
  return Object.fromEntries(COLLECTIONS.map((collection) => {
    const points = samples.flatMap((sample) => {
      const interval = sample.intervals && sample.intervals[collection];
      if (!interval || interval.delta <= 0 || interval.secondsPerUnit == null) {
        return [];
      }
      return [{ x: interval.countBefore, y: interval.secondsPerUnit }];
    });

    if (points.length < 3) {
      return [collection, {
        points: points.length,
        classification: "insufficient data",
        linear: null,
        exponential: null,
      }];
    }

    // Perform linear and exponential regression fits on the points
    const linear = linearFit(points);
    const exponential = exponentialFit(points);
    if (!linear || !exponential) {
      return [collection, {
        points: points.length,
        classification: "insufficient count variation",
        linear,
        exponential,
      }];
    }
    const difference = Math.abs(linear.rSquared - exponential.rSquared);
    const classification = difference < 0.05
      ? "similar fit"
      : (linear.rSquared > exponential.rSquared ? "linear" : "exponential");

    return [collection, {
      points: points.length,
      classification,
      linear,
      exponential,
    }];
  }));
}

// Monitor class that periodically polls the database for collection counts and status updates, storing samples and providing snapshots and export data
class Monitor {
  constructor({ dbProvider, pollIntervalMs, logger = console, clock = Date.now }) {
    if (typeof dbProvider !== "function") {
      throw new TypeError("dbProvider must be a function");
    }
    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new RangeError("pollIntervalMs must be a positive integer");
    }

    this.dbProvider = dbProvider;
    this.pollIntervalMs = pollIntervalMs;
    this.logger = logger;
    this.clock = clock;
    this.runId = randomUUID();
    this.previousSample = null;
    this.latestSample = null;
    this.lastStatusId = null;
    this.statusUpdates = [];
    this.stages = {};
    this.cloneLocTotal = 0;
    this.cloneInstanceCount = 0;
    this.lastCloneId = null;
    this.sampleIndexCreated = false;
    this.connected = false;
    this.lastError = null;
    this.running = false;
    this.timer = null;
  }

  // Read new status updates from the database, either all updates if no lastStatusId is set, or only updates after the lastStatusId
  async _readNewStatusUpdates(db) {
    const collection = db.collection("statusUpdates");
    if (this.lastStatusId == null) {
      const updates = await collection.find({})
        .sort({ _id: -1 })
        .limit(MAX_STATUS_UPDATES)
        .toArray();
      updates.reverse();
      return { updates, lastId: updates.length ? updates[updates.length - 1]._id : null };
    }

    const updates = await collection.find({ _id: { $gt: this.lastStatusId } })
      .sort({ _id: 1 })
      .limit(1000)
      .toArray();
    return {
      updates,
      lastId: updates.length ? updates[updates.length - 1]._id : this.lastStatusId,
    };
  }

  // Use the detector's stage messages to persist wall-clock durations in monitor samples.
  _recordStageUpdates(updates, counts) {
    const parseTimestamp = (value) => {
      const timestamp = new Date(value);
      return Number.isNaN(timestamp.getTime()) ? null : timestamp;
    };
    const startStage = (name, timestamp) => {
      const previousCounts = this.previousSample ? this.previousSample.counts : null;
      const startCounts = name === "expansion"
        ? {
          files: counts.files,
          chunks: counts.chunks,
          candidates: counts.candidates > 0
            ? counts.candidates
            : (previousCounts?.candidates || this.stages.candidateGeneration?.outputUnits || 0),
          clones: previousCounts ? previousCounts.clones : counts.clones,
        }
        : previousCounts
          ? {
            files: previousCounts.files,
            chunks: previousCounts.chunks,
            candidates: previousCounts.candidates,
            clones: previousCounts.clones,
          }
          : null;
      this.stages[name] = {
        status: "running",
        startedAt: timestamp.toISOString(),
        completedAt: null,
        elapsedMs: null,
        outputUnits: null,
        secondsPerUnit: null,
        startCounts,
      };
    };
    const finishStage = (name, timestamp, outputUnits) => {
      const stage = this.stages[name];
      if (!stage || stage.status !== "running") {
        return;
      }

      const elapsedMs = timestamp.getTime() - Date.parse(stage.startedAt);
      stage.status = "complete";
      stage.completedAt = timestamp.toISOString();
      stage.elapsedMs = elapsedMs;
      stage.outputUnits = Number.isFinite(outputUnits) ? Math.max(0, outputUnits) : null;
      stage.secondsPerUnit = stage.outputUnits > 0
        ? elapsedMs / (1000 * stage.outputUnits)
        : null;
    };

    // Process each status update, starting or finishing stages based on the message content and updating counts accordingly
    for (const update of updates) {
      const timestamp = parseTimestamp(update.timestamp);
      if (!timestamp) {
        this.logger.warn?.(`Ignoring status update with invalid timestamp: ${update.timestamp}`);
        continue;
      }

      const message = String(update.message || "");
      if (message === "Reading and Processing files...") {
        startStage("fileIngestion", timestamp);
      } else if (message.startsWith("Storing chunks of size")) {
        const startFileCount = this.stages.fileIngestion?.startCounts?.files;
        finishStage(
          "fileIngestion",
          timestamp,
          startFileCount == null ? null : counts.files - startFileCount,
        );
        startStage("chunkGeneration", timestamp);
      } else if (message === "Identifying Clone Candidates...") {
        const startChunkCount = this.stages.chunkGeneration?.startCounts?.chunks;
        finishStage(
          "chunkGeneration",
          timestamp,
          startChunkCount == null ? null : counts.chunks - startChunkCount,
        );
        startStage("candidateGeneration", timestamp);
      } else {
        const foundCandidates = message.match(/^Found (\d+) candidates$/);
        if (foundCandidates) {
          finishStage("candidateGeneration", timestamp, Number(foundCandidates[1]));
        } else if (message === "Expanding Candidates...") {
          startStage("expansion", timestamp);
        }
      }
    }
  }

  // Process only newly inserted clone documents so LOC metrics do not rescan all clones each poll.
  async _updateCloneLocTotals(db) {
    const pipeline = [];
    if (this.lastCloneId != null) {
      pipeline.push({ $match: { _id: { $gt: this.lastCloneId } } });
    }
    pipeline.push(
      { $unwind: "$instances" },
      {
        $group: {
          _id: null,
          totalLoc: {
            $sum: {
              // Source ranges are inclusive, so count both the first and last line.
              $add: [
                { $subtract: ["$instances.endLine", "$instances.startLine"] },
                1,
              ],
            },
          },
          instanceCount: { $sum: 1 },
          lastCloneId: { $max: "$_id" },
        },
      },
    );
    const [stats] = await db.collection("clones").aggregate(pipeline).toArray();
    if (stats) {
      this.cloneLocTotal += stats.totalLoc;
      this.cloneInstanceCount += stats.instanceCount;
      this.lastCloneId = stats.lastCloneId;
    }
  }

  // Poll the database once for collection counts and status updates, creating a new sample and updating the monitor state
  async pollOnce() {
    const db = await this.dbProvider();
    const sampleCollection = db.collection(SAMPLE_COLLECTION);
    if (!this.sampleIndexCreated) {
      await sampleCollection.createIndex({ runId: 1, sampledAt: 1 });
      this.sampleIndexCreated = true;
    }
    const counts = Object.fromEntries(await Promise.all(COLLECTIONS.map(async (collection) => (
      [collection, await db.collection(collection).estimatedDocumentCount()]
    ))));
    const statusResult = await this._readNewStatusUpdates(db);
    this._recordStageUpdates(statusResult.updates, counts);
    if (this.previousSample && counts.clones < this.previousSample.counts.clones) {
      this.cloneLocTotal = 0;
      this.cloneInstanceCount = 0;
      this.lastCloneId = null;
    }
    await this._updateCloneLocTotals(db);
    const sampledAt = this.clock();
    const sampledAtIso = new Date(sampledAt).toISOString();
    const expansion = this.stages.expansion;
    for (const stage of Object.values(this.stages)) {
      if (stage.status === "running") {
        stage.elapsedMs = Math.max(0, Date.parse(sampledAtIso) - Date.parse(stage.startedAt));
      }
    }
    if (expansion?.status === "running" && counts.candidates === 0) {
      // Candidate exhaustion is the available completion signal; the detector emits no expansion-finished message.
      const elapsedMs = Date.parse(sampledAtIso) - Date.parse(expansion.startedAt);
      const clonesProduced = expansion.startCounts
        ? Math.max(0, counts.clones - expansion.startCounts.clones)
        : null;
      const candidatesRemoved = expansion.startCounts
        ? Math.max(0, expansion.startCounts.candidates - counts.candidates)
        : null;
      Object.assign(expansion, {
        status: "complete",
        completedAt: sampledAtIso,
        elapsedMs,
        outputUnits: clonesProduced,
        secondsPerUnit: clonesProduced > 0 ? elapsedMs / (1000 * clonesProduced) : null,
        candidatesRemoved,
        secondsPerCandidateRemoved: candidatesRemoved > 0
          ? elapsedMs / (1000 * candidatesRemoved)
          : null,
      });
    }
    const sample = createSample({
      runId: this.runId,
      sampledAt,
      counts,
      previousSample: this.previousSample,
      metrics: {
        // This is a global ratio of estimated collection counts, not a per-file mean.
        averageChunksPerFile: counts.files > 0 ? counts.chunks / counts.files : null,
        // Divide summed inclusive instance lengths by the number of stored clone instances.
        averageCloneSizeLoc: this.cloneInstanceCount > 0
          ? this.cloneLocTotal / this.cloneInstanceCount
          : null,
        cloneInstancesMeasured: this.cloneInstanceCount,
      },
      stages: this.stages,
    });

    await sampleCollection.insertOne(sample);
    this.previousSample = sample;
    this.latestSample = sample;
    this.lastStatusId = statusResult.lastId;
    this.statusUpdates = [...this.statusUpdates, ...statusResult.updates].slice(-MAX_STATUS_UPDATES);
    this.connected = true;
    this.lastError = null;
    return sample;
  }

  start() {
    if (this.running) {
      return;
    }
    this.running = true;
    this._schedulePoll(0);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  // Schedule the next poll after a specified delay, handling errors and rescheduling if still running
  _schedulePoll(delayMs) {
    this.timer = setTimeout(async () => {
      try {
        await this.pollOnce();
      } catch (error) {
        this.connected = false;
        this.lastError = error.message;
        this.logger.error(`Monitor poll failed: ${error.message}`);
      } finally {
        if (this.running) {
          this._schedulePoll(this.pollIntervalMs);
        }
      }
    }, delayMs);
  }

  // Get a snapshot of the current monitor state, including the latest sample, trends, and status updates
  async getSnapshot() {
    const db = await this.dbProvider();
    const samples = await db.collection(SAMPLE_COLLECTION)
      .find({ runId: this.runId })
      .sort({ sampledAt: -1 })
      .limit(MAX_SAMPLES_IN_API)
      .toArray();
    samples.reverse();
    return {
      runId: this.runId,
      pollIntervalMs: this.pollIntervalMs,
      connected: this.connected,
      lastError: this.lastError,
      currentCounts: this.latestSample ? this.latestSample.counts : null,
      currentMetrics: this.latestSample ? this.latestSample.metrics : null,
      sampledAt: this.latestSample ? this.latestSample.sampledAt : null,
      samples,
      trends: analyzeTrends(samples),
      statusUpdates: this.statusUpdates,
    };
  }

  // Get export data for the current run, including all samples, trends, and status updates
  async getExportData() {
    const db = await this.dbProvider();
    const [samples, statusUpdates] = await Promise.all([
      db.collection(SAMPLE_COLLECTION)
        .find({ runId: this.runId })
        .sort({ sampledAt: 1 })
        .toArray(),
      db.collection("statusUpdates").find({}).sort({ _id: 1 }).toArray(),
    ]);
    return {
      runId: this.runId,
      pollIntervalMs: this.pollIntervalMs,
      samples,
      trends: analyzeTrends(samples),
      statusUpdates,
    };
  }
}

// Convert an array of samples to CSV format, including headers and quoted values for special characters
function toCsv(samples) {
  const fields = ["sampledAt", "elapsedMs"];
  for (const collection of COLLECTIONS) {
    fields.push(
      `${collection}Count`,
      `${collection}Delta`,
      `${collection}UnitsPerSecond`,
      `${collection}SecondsPerUnit`,
      `${collection}UnitsRemovedPerSecond`,
      `${collection}SecondsPerRemovedUnit`,
    );
  }
  fields.push(
    "averageChunksPerFile",
    "averageCloneSizeLoc",
    "cloneInstancesMeasured",
  );
  for (const stageName of STAGE_NAMES) {
    fields.push(
      `${stageName}Status`,
      `${stageName}ElapsedMs`,
      `${stageName}OutputUnits`,
      `${stageName}SecondsPerUnit`,
    );
  }
  fields.push("expansionCandidatesRemoved", "expansionSecondsPerCandidateRemoved");
  const quote = (value) => {
    const text = value == null ? "" : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  // Generate CSV rows for each sample, quoting values as needed and joining them with commas
  const rows = samples.map((sample) => {
    const values = [sample.sampledAt, sample.elapsedMs];
    for (const collection of COLLECTIONS) {
      const interval = sample.intervals && sample.intervals[collection];
      values.push(
        sample.counts[collection],
        interval ? interval.delta : "",
        interval ? interval.unitsPerSecond : "",
        interval ? interval.secondsPerUnit : "",
        interval ? interval.unitsRemovedPerSecond : "",
        interval ? interval.secondsPerRemovedUnit : "",
      );
    }
    values.push(
      sample.metrics ? sample.metrics.averageChunksPerFile : "",
      sample.metrics ? sample.metrics.averageCloneSizeLoc : "",
      sample.metrics ? sample.metrics.cloneInstancesMeasured : "",
    );
    for (const stageName of STAGE_NAMES) {
      const stage = sample.stages && sample.stages[stageName];
      values.push(
        stage ? stage.status : "",
        stage ? stage.elapsedMs : "",
        stage ? stage.outputUnits : "",
        stage ? stage.secondsPerUnit : "",
      );
    }
    const expansion = sample.stages && sample.stages.expansion;
    values.push(
      expansion ? expansion.candidatesRemoved : "",
      expansion ? expansion.secondsPerCandidateRemoved : "",
    );
    return values.map(quote).join(",");
  });
  return [fields.join(","), ...rows].join("\n");
}

// Export the constants, Monitor class, and helper functions for use in other modules
module.exports = {
  COLLECTIONS,
  Monitor,
  analyzeTrends,
  createSample,
  toCsv,
};