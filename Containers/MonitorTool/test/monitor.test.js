//Test suite for the monitor module, which tracks collection counts and processing trends over time.
const test = require("node:test");
const assert = require("node:assert/strict");
const { analyzeTrends, createSample, Monitor, toCsv } = require("../src/monitor");

// Helper function to create a counts object with the same value for all collection types.
const counts = (value) => ({
  files: value,
  chunks: value,
  candidates: value,
  clones: value,
});

// Test that samples correctly calculate per-interval count deltas and processing time.
test("samples calculate per-interval count deltas and processing time", () => {
  const first = createSample({
    runId: "test",
    sampledAt: "2026-01-01T00:00:00.000Z",
    counts: counts(10),
  });
  const second = createSample({
    runId: "test",
    sampledAt: "2026-01-01T00:00:05.000Z",
    counts: counts(20),
    previousSample: first,
  });

  assert.equal(first.intervals, null);
  assert.equal(second.intervals.files.delta, 10);
  assert.equal(second.intervals.files.unitsPerSecond, 2);
  assert.equal(second.intervals.files.secondsPerUnit, 0.5);
  assert.equal(second.intervals.files.countBefore, 10);
});

// Test that non-increasing collection counts do not result in a positive processing rate.
test("non-increasing collection counts do not claim a positive processing rate", () => {
  const previous = createSample({
    runId: "test",
    sampledAt: "2026-01-01T00:00:00.000Z",
    counts: counts(20),
  });
  const next = createSample({
    runId: "test",
    sampledAt: "2026-01-01T00:00:05.000Z",
    counts: counts(12),
    previousSample: previous,
  });

  assert.equal(next.intervals.files.delta, -8);
  assert.equal(next.intervals.files.unitsPerSecond, null);
  assert.equal(next.intervals.files.secondsPerUnit, null);
  assert.equal(next.intervals.files.unitsRemoved, 8);
  assert.equal(next.intervals.files.unitsRemovedPerSecond, 1.6);
  assert.equal(next.intervals.files.secondsPerRemovedUnit, 0.625);
});

// Test that trend analysis can distinguish between linear and exponential growth patterns.
test("trend analysis compares linear and exponential time-per-unit fits", () => {
  const samples = [1, 2, 4, 8].map((time, index) => ({
    intervals: {
      files: {
        countBefore: index + 1,
        delta: 1,
        secondsPerUnit: time,
      },
    },
  }));
  const trend = analyzeTrends(samples).files;

  assert.equal(trend.points, 4);
  assert.equal(trend.classification, "exponential");
  assert.ok(trend.exponential.rSquared > trend.linear.rSquared);
  assert.ok(trend.exponential.growthFactorPer1000Units > 1e300);
});

// Test that trend analysis reports insufficient observations when no samples are provided.
test("trend analysis reports insufficient observations", () => {
  const trend = analyzeTrends([]).files;
  assert.equal(trend.classification, "insufficient data");
  assert.equal(trend.linear, null);
});

// Test that trend analysis handles repeated starting counts without throwing errors.
test("trend analysis handles repeated starting counts without throwing", () => {
  const samples = [1, 2, 3].map((time) => ({
    intervals: {
      files: { countBefore: 5, delta: 1, secondsPerUnit: time },
    },
  }));
  const trend = analyzeTrends(samples).files;

  assert.equal(trend.classification, "insufficient count variation");
  assert.equal(trend.linear, null);
});

// Test that CSV export includes collection counts, interval metrics, and timestamps.
test("CSV export includes collection counts and interval metrics", () => {
  const sample = createSample({
    runId: "test",
    sampledAt: "2026-01-01T00:00:00.000Z",
    counts: counts(10),
  });
  const csv = toCsv([sample]);
  assert.match(csv, /filesCount/);
  assert.match(csv, /chunksSecondsPerUnit/);
  assert.match(csv, /candidatesUnitsRemovedPerSecond/);
  assert.match(csv, /2026-01-01T00:00:00.000Z/);
});

// Test that the monitor persists samples and correctly receives new status updates over time.
test("monitor persists regular samples and receives new status updates", async () => {
  const collections = {
    files: [{}],
    chunks: [{}, {}],
    candidates: [],
    clones: [],
    statusUpdates: [{ _id: 1, timestamp: "first", message: "started" }],
    monitorSamples: [],
  };
  // Mock database provider that simulates MongoDB collection operations.
  const database = {
    collection(name) {
      return {
        estimatedDocumentCount: async () => collections[name].length,
        createIndex: async () => "runId_1_sampledAt_1",
        find(filter = {}) {
          let documents = collections[name].filter((document) => {
            if (filter.runId && document.runId !== filter.runId) {
              return false;
            }
            // Filter documents based on _id greater than the specified value, if provided.
            return !filter._id || !filter._id.$gt || document._id > filter._id.$gt;
          });
          let sortField;
          let sortDirection;
          let limit = Infinity;
          return {
            sort(order) {
              [sortField] = Object.keys(order);
              sortDirection = order[sortField];
              return this;
            },
            limit(value) {
              limit = value;
              return this;
            },
            // Convert the filtered and sorted documents to an array, applying the specified limit.
            async toArray() {
              documents = documents.slice().sort((left, right) => (
                (left[sortField] < right[sortField] ? -1 : 1) * sortDirection
              ));
              return documents.slice(0, limit);
            },
          };
        },
        aggregate(pipeline) {
          const idRange = pipeline.find((stage) => stage.$match)?.$match?._id;
          let documents = collections[name];
          if (idRange && idRange.$gt != null) {
            documents = documents.filter((document) => document._id > idRange.$gt);
          }
          const instances = documents.flatMap((document) => document.instances || []);
          const rows = instances.length
            ? [{
              totalLoc: instances.reduce(
                (total, instance) => total + instance.endLine - instance.startLine + 1,
                0,
              ),
              instanceCount: instances.length,
              lastCloneId: Math.max(...documents.map((document) => document._id)),
            }]
            : [];
          return { toArray: async () => rows };
        },
        // Simulate inserting a document into the collection.
        insertOne: async (document) => collections[name].push(document),
      };
    },
  };
  // Initialize the monitor with a mock database provider, polling interval, and a fixed clock for testing.
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const monitor = new Monitor({
    dbProvider: async () => database,
    pollIntervalMs: 5000,
    clock: () => now,
    logger: { error() {} },
  });

  // Perform two polling cycles, simulating the addition of files and status updates between polls.
  await monitor.pollOnce();
  collections.files.push({});
  collections.statusUpdates.push({ _id: 2, timestamp: "second", message: "stored files" });
  now += 5000;
  await monitor.pollOnce();
  const snapshot = await monitor.getSnapshot();

  assert.equal(collections.monitorSamples.length, 2);
  assert.equal(snapshot.currentCounts.files, 2);
  assert.equal(snapshot.samples[1].intervals.files.delta, 1);
  assert.deepEqual(snapshot.statusUpdates.map((update) => update.message), ["started", "stored files"]);
});

test("monitor stores derived averages and stage durations without recounting old clones", async () => {
  const collections = {
    files: [{}, {}],
    chunks: Array.from({ length: 10 }, () => ({})),
    candidates: [{}, {}],
    clones: [{
      _id: 1,
      instances: [
        { startLine: 10, endLine: 14 },
        { startLine: 20, endLine: 23 },
      ],
    }],
    statusUpdates: [],
    monitorSamples: [],
  };
  const database = {
    collection(name) {
      return {
        estimatedDocumentCount: async () => collections[name].length,
        createIndex: async () => "runId_1_sampledAt_1",
        find(filter = {}) {
          let documents = collections[name].filter((document) => {
            if (filter.runId && document.runId !== filter.runId) {
              return false;
            }
            return !filter._id || !filter._id.$gt || document._id > filter._id.$gt;
          });
          let sortField;
          let sortDirection;
          let limit = Infinity;
          return {
            sort(order) {
              [sortField] = Object.keys(order);
              sortDirection = order[sortField];
              return this;
            },
            limit(value) {
              limit = value;
              return this;
            },
            async toArray() {
              documents = documents.slice().sort((left, right) => (
                (left[sortField] < right[sortField] ? -1 : 1) * sortDirection
              ));
              return documents.slice(0, limit);
            },
          };
        },
        aggregate(pipeline) {
          const idRange = pipeline.find((stage) => stage.$match)?.$match?._id;
          let documents = collections[name];
          if (idRange && idRange.$gt != null) {
            documents = documents.filter((document) => document._id > idRange.$gt);
          }
          const instances = documents.flatMap((document) => document.instances || []);
          const rows = instances.length
            ? [{
              totalLoc: instances.reduce(
                (total, instance) => total + instance.endLine - instance.startLine + 1,
                0,
              ),
              instanceCount: instances.length,
              lastCloneId: Math.max(...documents.map((document) => document._id)),
            }]
            : [];
          return { toArray: async () => rows };
        },
        insertOne: async (document) => collections[name].push(document),
      };
    },
  };

  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const monitor = new Monitor({
    dbProvider: async () => database,
    pollIntervalMs: 5000,
    clock: () => now,
    logger: { error() {}, warn() {} },
  });
  await monitor.pollOnce();

  collections.statusUpdates.push(
    { _id: 1, timestamp: "2026-01-01T00:00:01.000Z", message: "Reading and Processing files..." },
    { _id: 2, timestamp: "2026-01-01T00:00:05.000Z", message: "Storing chunks of size 5 ..." },
    { _id: 3, timestamp: "2026-01-01T00:00:10.000Z", message: "Identifying Clone Candidates..." },
    { _id: 4, timestamp: "2026-01-01T00:00:11.000Z", message: "Found 2 candidates" },
    { _id: 5, timestamp: "2026-01-01T00:00:12.000Z", message: "Expanding Candidates..." },
  );
  now += 15000;
  await monitor.pollOnce();

  collections.candidates = [];
  collections.clones.push({
    _id: 2,
    instances: [{ startLine: 100, endLine: 109 }],
  });
  now += 5000;
  const finalSample = await monitor.pollOnce();

  assert.equal(finalSample.metrics.averageChunksPerFile, 5);
  assert.equal(finalSample.metrics.averageCloneSizeLoc, 19 / 3);
  assert.equal(finalSample.metrics.cloneInstancesMeasured, 3);
  assert.equal(finalSample.stages.fileIngestion.elapsedMs, 4000);
  assert.equal(finalSample.stages.candidateGeneration.elapsedMs, 1000);
  assert.equal(finalSample.stages.candidateGeneration.outputUnits, 2);
  assert.equal(finalSample.stages.expansion.elapsedMs, 8000);
  assert.equal(finalSample.stages.expansion.outputUnits, 1);
  assert.equal(finalSample.stages.expansion.candidatesRemoved, 2);
  assert.deepEqual(collections.monitorSamples[2].metrics, finalSample.metrics);

  const csv = toCsv([finalSample]);
  assert.match(csv, /averageCloneSizeLoc/);
  assert.match(csv, /candidateGenerationElapsedMs/);
  assert.match(csv, /expansionCandidatesRemoved/);
  const [header, sampleRow] = csv.split("\n");
  assert.equal(header.split(",").length, sampleRow.split(",").length);
});
