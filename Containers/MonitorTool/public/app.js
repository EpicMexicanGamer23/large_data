//Application code for the monitor tool. This file is loaded in the browser and is responsible for fetching data from the server and updating the UI.
(function () {
  // The collections we are monitoring
  const collections = ["files", "chunks", "candidates", "clones"];
  const countsElement = document.getElementById("counts");
  const intervalElement = document.getElementById("intervals");
  const derivedMetricsElement = document.getElementById("derived-metrics");
  const stageMetricsElement = document.getElementById("stage-metrics");
  const chartElement = document.getElementById("charts");
  const updatesElement = document.getElementById("updates");
  const errorElement = document.getElementById("error");
  const numberFormat = new Intl.NumberFormat();
  let refreshTimer;
  let refreshIntervalMs;

  // Schedule a refresh of the data at the specified interval.
  // If the interval is less than 1 second, it will be rounded up to 1 second.
  // If a refresh is already scheduled with the same interval, it will not be rescheduled.
  function scheduleRefresh(intervalMs) {
    const delay = Math.max(1000, intervalMs);
    if (refreshTimer && refreshIntervalMs === delay) {
      return;
    }
    if (refreshTimer) {
      window.clearInterval(refreshTimer);
    }
    refreshIntervalMs = delay;
    refreshTimer = window.setInterval(refresh, delay);
  }

  // Add a cell to the specified row with the specified value.
  // If the value is null or undefined, it will be displayed as "—".
  function addCell(row, value) {
    const cell = document.createElement("td");
    cell.textContent = value;
    row.appendChild(cell);
  }

  // Format a number with the specified number of digits.
  // If the value is null or undefined, it will be displayed as "—".
  function format(value, digits = 3) {
    return value == null || !Number.isFinite(value)
      ? "—"
      : new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(value);
  }

  // Render the counts for each collection in the UI.
  function renderCounts(counts) {
    countsElement.replaceChildren();
    for (const collection of collections) {
      const card = document.createElement("article");
      card.className = "count-card";
      const label = document.createElement("h3");
      label.textContent = collection;
      const value = document.createElement("p");
      value.textContent = numberFormat.format(counts[collection]);
      card.append(label, value);
      countsElement.appendChild(card);
    }
  }

  // Render the intervals for each collection in the UI.
  function renderIntervals(snapshot) {
    intervalElement.replaceChildren();
    const latest = snapshot.samples[snapshot.samples.length - 1];
    for (const collection of collections) {
      const row = document.createElement("tr");
      const interval = latest && latest.intervals && latest.intervals[collection];
      const trend = snapshot.trends[collection];
      addCell(row, collection);
      addCell(row, interval ? format(interval.delta, 0) : "—");
      addCell(row, interval ? format(interval.unitsPerSecond) : "—");
      addCell(row, interval ? format(interval.secondsPerUnit, 6) : "—");
      addCell(row, interval ? format(interval.unitsRemovedPerSecond) : "—");
      addCell(row, interval ? format(interval.secondsPerRemovedUnit, 6) : "—");
      addCell(row, trend ? `${trend.classification} (${trend.points} intervals)` : "—");
      intervalElement.appendChild(row);
    }
    // Display the last sample time and interval if available
    if (latest) {
      const elapsedMs = latest.elapsedMs;
      document.getElementById("sample-time").textContent =
        `Last sample ${new Date(latest.sampledAt).toLocaleString()}`
        + (elapsedMs == null ? "" : ` · interval ${format(elapsedMs / 1000, 1)} s`);
    }
  }

  // Show stored averages and stage-level timings alongside the collection intervals.
  function renderDerivedMetrics(snapshot) {
    const latest = snapshot.samples[snapshot.samples.length - 1];
    const metrics = latest && latest.metrics ? latest.metrics : {};
    derivedMetricsElement.replaceChildren();

    for (const [label, value, detail] of [
      ["Average chunks per file", format(metrics.averageChunksPerFile), "chunks / stored files"],
      ["Average clone size", format(metrics.averageCloneSizeLoc), "LOC per clone instance"],
      ["Clone instances measured", format(metrics.cloneInstancesMeasured, 0), "included in LOC average"],
    ]) {
      const card = document.createElement("article");
      card.className = "count-card";
      const heading = document.createElement("h3");
      heading.textContent = label;
      const reading = document.createElement("p");
      reading.textContent = value;
      const note = document.createElement("span");
      note.className = "muted";
      note.textContent = detail;
      card.append(heading, reading, note);
      derivedMetricsElement.appendChild(card);
    }

    stageMetricsElement.replaceChildren();
    const stages = latest && latest.stages ? latest.stages : {};
    for (const [name, label] of [
      ["fileIngestion", "File discovery and storage"],
      ["chunkGeneration", "Chunk generation and storage"],
      ["candidateGeneration", "Candidate identification"],
      ["expansion", "Candidate expansion"],
    ]) {
      const stage = stages[name];
      const row = document.createElement("tr");
      addCell(row, label);
      addCell(row, stage ? stage.status : "not observed");
      addCell(row, stage && stage.elapsedMs != null ? `${format(stage.elapsedMs / 1000, 1)} s` : "—");
      addCell(row, stage && stage.outputUnits != null ? format(stage.outputUnits, 0) : "—");
      addCell(row, stage && stage.candidatesRemoved != null
        ? format(stage.candidatesRemoved, 0)
        : "—");
      addCell(row, stage && stage.secondsPerUnit != null ? format(stage.secondsPerUnit, 6) : "—");
      addCell(row, stage && stage.secondsPerCandidateRemoved != null
        ? format(stage.secondsPerCandidateRemoved, 6)
        : "—");
      stageMetricsElement.appendChild(row);
    }
  }

  // Render the status updates in the UI.
  function renderUpdates(updates) {
    updatesElement.replaceChildren();
    if (updates.length === 0) {
      const item = document.createElement("li");
      item.textContent = "No detector status updates yet.";
      updatesElement.appendChild(item);
      return;
    }
    // Render updates in reverse order (most recent first)
    for (const update of updates.slice().reverse()) {
      const item = document.createElement("li");
      const time = document.createElement("time");
      time.textContent = update.timestamp || "";
      const message = document.createElement("span");
      message.textContent = update.message || "";
      item.append(time, message);
      updatesElement.appendChild(item);
    }
  }

  // Render the charts for each collection in the UI.
  function renderCharts(samples, trends) {
    chartElement.replaceChildren();
    for (const collection of collections) {
      const panel = document.createElement("article");
      panel.className = "chart-panel";
      const heading = document.createElement("h3");
      heading.textContent = collection;
      const chart = document.createElement("div");
      chart.className = "chart";
      panel.append(heading, chart);
      chartElement.appendChild(panel);
      // Render the trend chart using the MonitorCharts library if available
      if (window.MonitorCharts && typeof window.MonitorCharts.renderTrendChart === "function") {
        window.MonitorCharts.renderTrendChart(chart, samples, collection, trends[collection]);
      } else {
        chart.textContent = "Chart renderer could not be loaded.";
      }
    }
  }

  // Fetch the latest snapshot from the server and update the UI.
  async function refresh() {
    try {
      // Fetch the latest snapshot from the server with no caching
      const response = await fetch("/api/snapshot", { cache: "no-store" });
      const snapshot = await response.json();
      if (!response.ok) {
        throw new Error(snapshot.lastError || "Waiting for the first successful database sample");
      }

      // Update the UI with the latest snapshot data
      errorElement.textContent = "";
      document.getElementById("connection").textContent = `Connected · run ${snapshot.runId}`;
      document.getElementById("connection").className = "connection connected";
      if (snapshot.currentCounts) {
        renderCounts(snapshot.currentCounts);
      }
      renderIntervals(snapshot);
      renderDerivedMetrics(snapshot);
      renderCharts(snapshot.samples, snapshot.trends);
      renderUpdates(snapshot.statusUpdates);
      scheduleRefresh(snapshot.pollIntervalMs);
      // Update the document title with the current counts
    } catch (error) {
      document.getElementById("connection").textContent = "Database unavailable";
      document.getElementById("connection").className = "connection disconnected";
      errorElement.textContent = error.message;
      scheduleRefresh(5000);
    }
  }

  refresh();
}());
