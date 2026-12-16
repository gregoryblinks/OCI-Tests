// ExposedFlow API v1. All times are New York wall-clock times.
// Daily sessions include the start and exclude the end, using bar opens.
// An earlier end crosses midnight. Equal times give a full 24-hour session.
// In "From date" mode, the VWAP runs from YYYYMMDD and the start time
// through the latest bar. Load chart history covering the chosen anchor.

function vwapPlots(id) {
  var colors = {
    ny: ["#ffca46", "#dbae4e", "#c79a3d", "#b48736", "#a47832"],
    a:  ["#37d5f6", "#35b8d7", "#2ba4c3", "#2990ae", "#277e99"],
    b:  ["#ca9bff", "#b28ae6", "#a476d8", "#9166c2", "#8057af"]
  }[id];
  var name = id.toUpperCase();
  var plots = [{ id: id, title: name + " VWAP", color: colors[0] }];
  for (var k = 1; k <= 4; k++) {
    plots.push({ id: id + "_p" + k, title: name + " +" + k + " SD", color: colors[k] });
    plots.push({ id: id + "_m" + k, title: name + " -" + k + " SD", color: colors[k] });
  }
  return plots;
}

indicator({
  apiVersion: 1,
  id: "ny_session_vwap",
  name: "NY Session VWAP + Custom Anchors",
  short: "NY VWAP",
  version: "1.0",
  description: "New York 09:30–16:00 ET and two optional daily or dated VWAPs with volume-weighted ±1 to ±4 SD bands.",
  pane: "overlay",
  params: [
    { key: "source", label: "Price source", type: "choice", default: "HLC3", options: ["HLC3", "HL2", "Close"] },
    { key: "showNY", label: "NY weekdays 09:30–16:00 ET", type: "bool", default: true },
    { key: "nyBands", label: "NY bands ±1 to ±4 SD", type: "bool", default: true },

    { key: "aMode", label: "VWAP A", type: "choice", default: "Off", options: ["Off", "Daily", "From date"] },
    { key: "aHour", label: "A start hour (ET)", type: "int", default: 18, min: 0, max: 23 },
    { key: "aMinute", label: "A start minute", type: "int", default: 0, min: 0, max: 59 },
    { key: "aEndHour", label: "A daily end hour (ET)", type: "int", default: 17, min: 0, max: 23 },
    { key: "aEndMinute", label: "A daily end minute", type: "int", default: 0, min: 0, max: 59 },
    { key: "aDate", label: "A start date (YYYYMMDD, From date only)", type: "int", default: 0, min: 0, max: 99991231 },
    { key: "aBands", label: "A bands ±1 to ±4 SD", type: "bool", default: true },

    { key: "bMode", label: "VWAP B", type: "choice", default: "Off", options: ["Off", "Daily", "From date"] },
    { key: "bHour", label: "B start hour (ET)", type: "int", default: 3, min: 0, max: 23 },
    { key: "bMinute", label: "B start minute", type: "int", default: 0, min: 0, max: 59 },
    { key: "bEndHour", label: "B daily end hour (ET)", type: "int", default: 16, min: 0, max: 23 },
    { key: "bEndMinute", label: "B daily end minute", type: "int", default: 0, min: 0, max: 59 },
    { key: "bDate", label: "B start date (YYYYMMDD, From date only)", type: "int", default: 0, min: 0, max: 99991231 },
    { key: "bBands", label: "B bands ±1 to ±4 SD", type: "bool", default: true }
  ],
  plots: vwapPlots("ny").concat(vwapPlots("a"), vwapPlots("b")),
  compute: function (data, ta) {
    var bars = data.bars;
    var p = data.params;
    var lines = [];
    var stats = [];
    var minuteMs = 60000;
    var dayMs = 1440 * minuteMs;

    function priceOf(bar) {
      if (p.source === "Close") return bar.c;
      if (p.source === "HL2") return (bar.h + bar.l) / 2;
      return (bar.h + bar.l + bar.c) / 3;
    }

    function addLine(plot, width, style) {
      var points = [];
      lines.push({ id: plot.id, points: points, color: plot.color, width: width, lineStyle: style });
      return points;
    }

    function drawVwap(id, start, end, anchor, showBands) {
      var plots = vwapPlots(id);
      var center = addLine(plots[0], 2, "solid");
      var upper = [];
      var lower = [];
      var k;
      if (showBands) {
        for (k = 1; k <= 4; k++) {
          var style = k % 2 === 1 ? "dashed" : "dotted";
          upper[k] = addLine(plots[2 * k - 1], 1, style);
          lower[k] = addLine(plots[2 * k], 1, style);
        }
      }

      var offset = start * minuteMs;
      var duration = (end - start) * minuteMs;
      if (duration <= 0) duration += dayMs;
      var previousStart = null;
      var volume = 0;
      var mean = 0;
      var m2 = 0;

      for (var i = 0; i < bars.length; i++) {
        var bar = bars[i];
        var sessionStart = anchor;
        if (anchor === null) {
          // The most recent scheduled start is stable across midnight and data gaps.
          sessionStart = Math.floor((bar.t - offset) / dayMs) * dayMs + offset;
          if (bar.t >= sessionStart + duration) continue;
          if (id === "ny") {
            var weekday = ta.et(bar.t).dow;
            if (weekday === 0 || weekday === 6) continue;
          }
        } else if (bar.t < anchor) {
          continue;
        }

        if (sessionStart !== previousStart) {
          previousStart = sessionStart;
          volume = 0;
          mean = 0;
          m2 = 0;
        }

        // Weighted Welford update for the mean and population variance.
        // A zero-volume bar carries the last value only within its own session.
        var first = volume === 0;
        var price = priceOf(bar);
        if (bar.v > 0 && Number.isFinite(bar.v) && Number.isFinite(price)) {
          var delta = price - mean;
          volume += bar.v;
          mean += delta * (bar.v / volume);
          m2 += bar.v * delta * (price - mean);
        }
        if (volume === 0) continue;
        center.push({ i: i, value: mean, brk: first });
        if (!showBands) continue;
        var sd = Math.sqrt(Math.max(0, m2 / volume));
        for (k = 1; k <= 4; k++) {
          upper[k].push({ i: i, value: mean + k * sd, brk: first });
          lower[k].push({ i: i, value: mean - k * sd, brk: first });
        }
      }
    }

    function addCustom(id) {
      var mode = p[id + "Mode"];
      if (mode === "Off") return;
      var start = p[id + "Hour"] * 60 + p[id + "Minute"];
      var end = p[id + "EndHour"] * 60 + p[id + "EndMinute"];
      var anchor = null;
      if (mode === "From date") {
        var date = p[id + "Date"];
        var year = Math.floor(date / 10000);
        var month = Math.floor(date / 100) % 100;
        var day = date % 100;
        var midnight = Date.UTC(year, month - 1, day);
        var check = new Date(midnight);
        var name = "VWAP " + id.toUpperCase();
        if (year < 1000 || check.getUTCFullYear() !== year ||
            check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
          stats.push({ text: name + " needs a valid start date (YYYYMMDD)", color: "#ffb74d", corner: "tl" });
          return;
        }
        anchor = midnight + start * minuteMs;
        if (bars.length && anchor < bars[0].t) {
          stats.push({ text: name + " needs earlier chart history for " + date, color: "#ffb74d", corner: "tl" });
          return;
        }
      }
      drawVwap(id, start, end, anchor, p[id + "Bands"]);
    }

    if (p.showNY) drawVwap("ny", 9 * 60 + 30, 16 * 60, null, p.nyBands);
    addCustom("a");
    addCustom("b");
    return { lines: lines, stats: stats };
  }
});
