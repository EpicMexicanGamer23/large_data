const path = require("node:path");
const express = require("express");
const { MongoClient } = require("mongodb");
const { Monitor, toCsv } = require("./monitor");

// Define the port, polling interval, database name, and MongoDB URI from environment variables or use default values.
const port = Number(process.env.PORT || 3000);
const pollIntervalMs = Number(process.env.POLL_INTERVAL || 5000);
const databaseName = process.env.DBNAME || "cloneDetector";
const mongoUri = process.env.MONGODB_URI
  || `mongodb://${process.env.DBHOST || "localhost"}:${Number(process.env.DBPORT || 27017)}`;

// Validate the port number to ensure it is a safe integer within the valid range for TCP/UDP ports.
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw new RangeError("PORT must be an integer between 1 and 65535");
}

// Create a MongoDB client and a Monitor instance to handle database interactions and monitoring.
const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000 });
let clientConnected = false;
let connectionPromise = null;
const monitor = new Monitor({
  dbProvider: async () => {
    if (!clientConnected) {
      if (!connectionPromise) {
        connectionPromise = client.connect()
          .then(() => {
            clientConnected = true;
          })
          .catch((error) => {
            connectionPromise = null;
            throw error;
          });
      }
      await connectionPromise;
    }
    return client.db(databaseName);
  },
  pollIntervalMs,
});
const app = express();

// Helper function to wrap asynchronous route handlers and catch errors.
function asyncRoute(handler) {
  return (request, response, next) => {
    Promise.resolve(handler(request, response, next)).catch(next);
  };
}
// Define the /api/health endpoint to check the health of the monitor and return its status.
app.get("/api/health", (_request, response) => {
  response.status(monitor.connected ? 200 : 503).json({
    ok: monitor.connected,
    runId: monitor.runId,
    lastError: monitor.lastError,
  });
});
// Define the /api/snapshot endpoint to retrieve a snapshot of the monitor's current state.
app.get("/api/snapshot", asyncRoute(async (_request, response) => {
  const snapshot = await monitor.getSnapshot();
  response.status(snapshot.connected ? 200 : 503).json(snapshot);
}));

app.get("/export/json", asyncRoute(async (_request, response) => {
  response.set("Content-Disposition", 'attachment; filename="monitor-statistics.json"');
  response.json(await monitor.getExportData());
}));

app.get("/export/csv", asyncRoute(async (_request, response) => {
  const data = await monitor.getExportData();
  response.type("text/csv");
  response.set("Content-Disposition", 'attachment; filename="monitor-samples.csv"');
  response.send(toCsv(data.samples));
}));

app.get("/charts.js", (_request, response) => {
  response.sendFile(path.join(__dirname, "charts.js"));
});

app.use(express.static(path.join(__dirname, "..", "public")));

app.use((error, _request, response, _next) => {
  console.error(`Monitor request failed: ${error.message}`);
  response.status(500).json({ error: "Monitor request failed" });
});

// Start the server and begin monitoring, logging the port and polling interval for reference.
const server = app.listen(port, () => {
  console.log(`MonitorTool listening on port ${port}; polling every ${pollIntervalMs} ms`);
});
monitor.start();

async function shutdown() {
  monitor.stop();
  server.close(async () => {
    await client.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);