/*
 * OFI Pressure 1m bubbles | Bookmap model mlofi-adaptive-depth-1.3.0
 * JavaScript calculation and marker logic for an ordered market-by-order feed.
 * ExposedFlow custom indicator API v1 supplies bar summaries. To use this core
 * in ExposedFlow, bind it inside the platform to its ordered market-data stream.
 * It cannot calculate scores from the inputs passed to compute(data, ta) in v1.
 * Source: ofi-pressure-bookmap-1.3.0.jar
 * SHA-256: 336630b10bb9e21b78219319de4a3ec9447f049da871dee5f068e6fe9ddfd194
 * Numeric parity was checked against that JAR on replayed market events.
 * For a nondefault exponential decay, Java and JS Math.exp can round differently.
 * File export and desktop settings windows are specific to the Bookmap add-on.
 *
 * Integration with an event source:
 *   const config = new EngineConfig({}); // or supply original config.properties keys
 *   const engine = new PressureEngine(config, tickSize, record => {
 *       const marker = bubbleFor(record, config);
 *       if (marker) drawAt(marker.timeNs, marker.price, marker);
 *   });
 * drawAt represents the host's drawing function. Use one engine per instrument.
 *
 * Deliver original callbacks in sequence, including the clock and initial snapshot:
 *   engine.onTime(timestampNs);                    // Unix nanoseconds, BigInt
 *   engine.send(orderId, isBid, priceTicks, size); // snapshot and live orders
 *   engine.snapshotEnd();                          // actual end-of-snapshot event
 *   engine.replace(orderId, priceTicks, newSize);
 *   engine.cancel(orderId);
 *   engine.trade(priceTicks, size, side, isOtc);
 * side is +1 for Bookmap TradeInfo.isBidAggressor, -1 for false, 0 if unknown.
 * Preserve order IDs, event timestamps, callback ordering, and original tick units.
 * The callback emits closed one-minute records including unscored/invalid minutes.
 */
'use strict';

// Java Math.exp(-0.25 * rank), before normalization, for the 50 supported ranks.
// Preserve the bundled decay values across JavaScript runtimes with different math libraries.
const ofiDefaultDecayWeights = Object.freeze([
    1.0, 0.7788007830714049, 0.6065306597126334, 0.4723665527410147,
    0.36787944117144233, 0.2865047968601901, 0.22313016014842982, 0.17377394345044514,
    0.1353352832366127, 0.10539922456186433, 0.0820849986238988, 0.06392786120670757,
    0.049787068367863944, 0.03877420783172201, 0.0301973834223185, 0.023517745856009107,
    0.01831563888873418, 0.014264233908999256, 0.011108996538242306, 0.008651695203120634,
    0.006737946999085467, 0.005247518399181385, 0.004086771438464067, 0.003182780796509667,
    0.0024787521766663585, 0.0019304541362277093, 0.0015034391929775724, 0.0011708796207911744,
    9.118819655545162E-4, 7.10174388842549E-4, 5.530843701478336E-4, 4.3074254057568753E-4,
    3.3546262790251185E-4, 2.6125855730166754E-4, 2.0346836901064417E-4, 1.5846132511575126E-4,
    1.2340980408667956E-4, 9.61116520613947E-5, 7.48518298877006E-5, 5.829466373086881E-5,
    4.5399929762484854E-5, 3.535750085040998E-5, 2.7536449349747158E-5, 2.1445408316589164E-5,
    1.670170079024566E-5, 1.300729765406762E-5, 1.013009359863071E-5, 7.889324827200223E-6,
    6.14421235332821E-6, 4.785117392129009E-6,
]);

// Same property names and calibration defaults as Bookmap OFI Pressure 1.3.0.
class EngineConfig {
    constructor(properties = {}, defaultOutputDirectory = "~/Bookmap/OFI-Pressure/data") {
        const get = (key, fallback) => Object.prototype.hasOwnProperty.call(properties, key)
            ? String(properties[key]) : String(fallback);
        const integer = (key, fallback, low, high) => {
            const value = EngineConfig.trim(get(key, fallback));
            // Integer.parseInt also accepts decimal digits from BMP Unicode scripts.
            const digits = value.replace(/[^\x00-\x7f]/g, character => {
                if (!/\p{Nd}/u.test(character)) return character;
                const code = character.charCodeAt(0);
                let start = code;
                while (/\p{Nd}/u.test(String.fromCharCode(start - 1))) start--;
                return String((code - start) % 10);
            });
            const n = Number(digits);
            if (!/^[+-]?\d+$/.test(digits) || n < low || n > high) {
                throw new RangeError(`${key} must be an integer in [${low}, ${high}]`);
            }
            return n;
        };
        const number = (key, fallback, low, high) => {
            const n = EngineConfig.parseNumber(get(key, fallback));
            if (!Number.isFinite(n) || n < low || n > high) {
                throw new RangeError(`${key} must be finite and in [${low}, ${high}]`);
            }
            return n;
        };
        this.levels = integer("levels", 10, 1, 50);
        this.minLevels = integer("levels.minimum", Math.min(3, this.levels), 1, this.levels);
        this.window = integer("rolling.window.minutes", 60, 2, 10080);
        this.warmup = integer("rolling.minimum.minutes", Math.min(15, this.window), 2, this.window);
        this.benchmark = integer("rolling.benchmark.minutes", Math.min(60, this.window), this.warmup, this.window);
        this.maxOrders = integer("book.max.orders", 2000000, 1000, 10000000);
        this.decay = number("weights.decay", 0.25, 0, 5);
        this.varianceFloor = number("rolling.sd.floor", 1e-9, 1e-15, 1000);
        this.minCoverage = number("quality.minimum.coverage", 0.99, 0.5, 1);
        this.minBubbleZ = number("display.minimum.abs.z", 0, 0, 20);
        this.staleNanos = BigInt(Math.trunc(number("quality.stale.seconds", 30, 1, 3600) * 1e9));
        this.gapResetNanos = BigInt(Math.trunc(number("quality.clock.gap.seconds", 120, 60, 86400) * 1e9));
        this.depthMode = EngineConfig.trim(get("depth.mode", "EVENT")).toUpperCase();
        if (this.depthMode !== "EVENT" && this.depthMode !== "TIME") {
            throw new RangeError("depth.mode must be EVENT or TIME");
        }
        this.weightMode = EngineConfig.trim(get("weights.mode", "EXPONENTIAL")).toUpperCase();
        this.weights = new Array(this.levels);
        if (this.weightMode === "MANUAL") {
            const input = get("weights.manual", "");
            const items = input.split(",");
            // String.split(",") in Java discards trailing empty fields on nonempty strings.
            if (input.length > 0) {
                while (items.length && items[items.length - 1] === "") items.pop();
            }
            if (items.length !== this.levels) throw new RangeError("weights.manual must have exactly levels entries");
            this.weights = items.map(s => EngineConfig.parseNumber(s));
            if (!this.weights.every(Number.isFinite)) throw new RangeError("Nonfinite weight");
        } else if (this.weightMode === "UNIFORM" || this.weightMode === "EXPONENTIAL") {
            for (let rank = 0; rank < this.levels; rank++) {
                if (this.weightMode === "UNIFORM") this.weights[rank] = 1;
                else if (this.decay === 0.25) this.weights[rank] = ofiDefaultDecayWeights[rank];
                else this.weights[rank] = Math.exp(-this.decay * rank);
            }
        } else {
            throw new RangeError("weights.mode must be EXPONENTIAL, UNIFORM or MANUAL");
        }
        const mass = this.weights.reduce((sum, weight) => sum + Math.abs(weight), 0);
        if (!(mass > 0)) throw new RangeError("Weights cannot all be zero");
        for (let rank = 0; rank < this.levels; rank++) this.weights[rank] /= mass;
        if (!(this.activeWeightMass(this.minLevels) > 0)) {
            throw new RangeError("First levels.minimum weights cannot all be zero");
        }
        // Boolean.parseBoolean is case insensitive, and preserves surrounding whitespace.
        this.showWarmup = get("display.show.warmup", "true").toLowerCase() === "true";
        this.runLabel = EngineConfig.trim(get("run.label", "UNSPECIFIED"));
        this.outputRoot = get("output.directory", defaultOutputDirectory);
    }

    activeWeightMass(count) {
        if (!Number.isInteger(count) || count < this.minLevels || count > this.levels) {
            throw new RangeError("Invalid active rank count");
        }
        let mass = 0;
        for (let rank = 0; rank < count; rank++) mass += Math.abs(this.weights[rank]);
        return mass;
    }

    static trim(value) {
        return value.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "");
    }

    static parseNumber(value) {
        // Double.parseDouble accepts both Java decimal and hexadecimal floating literals.
        const literal = EngineConfig.trim(value).replace(/[fFdD]$/, "");
        if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(literal)) return Number(literal);
        const hex = /^([+-]?)0[xX]([\da-fA-F]*)(?:\.([\da-fA-F]*))?[pP]([+-]?\d+)$/.exec(literal);
        if (!hex || !(hex[2] || hex[3])) return NaN;
        const sign = hex[1] === "-" ? -1 : 1;
        const fraction = hex[3] || "";
        let magnitude = BigInt("0x" + hex[2] + fraction);
        if (magnitude === 0n) return sign * 0;
        const bits = magnitude.toString(2).length;
        const exponent = Number(hex[4]) - 4 * fraction.length;
        const leadingExponent = exponent + bits - 1;
        if (leadingExponent > 1023) return sign * Infinity;
        if (leadingExponent < -1075) return sign * 0;
        // Round to the nearest representable IEEE-754 value, including subnormals.
        const shift = Math.max(0, bits - 53, -1074 - exponent);
        if (shift > 0) {
            const s = BigInt(shift);
            const quotient = magnitude >> s;
            const remainder = magnitude - (quotient << s);
            const half = 1n << (s - 1n);
            magnitude = quotient + (remainder > half || (remainder === half && (quotient & 1n) !== 0n) ? 1n : 0n);
        }
        return sign * Number(magnitude) * 2 ** (exponent + shift);
    }
}

class BookFault extends Error {}

// Keep prices sorted from worst to best so a top-of-book read visits only the
// requested levels. A size change at an existing level leaves the index alone.
class PriceLadder {
    constructor(isBid) {
        this.isBid = isBid;
        this.prices = [];
        this.sizeByPrice = new Map();
    }

    priceIndex(price) {
        let low = 0;
        let high = this.prices.length;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            const preceding = this.isBid
                ? this.prices[middle] < price
                : this.prices[middle] > price;
            if (preceding) low = middle + 1;
            else high = middle;
        }
        return low;
    }

    add(price, change) {
        // The JVM accumulates integer sizes as longs, then converts a level's
        // depth to double when evaluating OFI and its denominator.
        const previous = this.sizeByPrice.get(price) || 0n;
        const next = previous + BigInt(change);
        if (next < 0n) throw new BookFault("NEGATIVE_AGGREGATE_DEPTH");
        if (next === 0n) {
            if (previous !== 0n) {
                this.sizeByPrice.delete(price);
                this.prices.splice(this.priceIndex(price), 1);
            }
        } else {
            if (previous === 0n) this.prices.splice(this.priceIndex(price), 0, price);
            this.sizeByPrice.set(price, next);
        }
    }

    top(prices, sizes) {
        const count = Math.min(prices.length, this.prices.length);
        for (let rank = 0; rank < count; rank++) {
            const price = this.prices[this.prices.length - 1 - rank];
            prices[rank] = price;
            sizes[rank] = Number(this.sizeByPrice.get(price));
        }
        prices.fill(0, count);
        sizes.fill(0, count);
        return count;
    }
}

class Top {
    constructor(levels) {
        this.bidPrice = new Array(levels).fill(0);
        this.askPrice = new Array(levels).fill(0);
        this.bidSize = new Array(levels).fill(0);
        this.askSize = new Array(levels).fill(0);
        this.bidLevels = 0;
        this.askLevels = 0;
        this.full = false;
        this.midpoint = NaN;
    }

    availableLevels() {
        return Math.min(this.bidLevels, this.askLevels);
    }

    hasBothSides() {
        return this.bidLevels > 0 && this.askLevels > 0;
    }

    locked() {
        return this.hasBothSides() && this.bidPrice[0] === this.askPrice[0];
    }

    crossed() {
        return this.hasBothSides() && this.bidPrice[0] > this.askPrice[0];
    }

    spreadTicks() {
        return this.hasBothSides() ? this.askPrice[0] - this.bidPrice[0] : NaN;
    }

    quoteState() {
        if (this.bidLevels === 0) return this.askLevels === 0 ? "EMPTY" : "NO_BID";
        if (this.askLevels === 0) return "NO_ASK";
        if (this.locked()) return "LOCKED";
        return this.crossed() ? "CROSSED" : "NORMAL";
    }

    valid(minimum) {
        if (minimum === undefined) return this.full && this.hasBothSides();
        return minimum > 0 && this.availableLevels() >= minimum;
    }

    averageDepth() {
        let sum = 0;
        for (let rank = 0; rank < this.bidSize.length; rank++) {
            sum += this.bidSize[rank] + this.askSize[rank];
        }
        return sum / (2 * this.bidSize.length);
    }
}

class OrderBook {
    constructor(maxOrders) {
        this.orders = new Map();
        this.bids = new PriceLadder(true);
        this.asks = new PriceLadder(false);
        this.maxOrders = maxOrders;
    }

    send(id, bid, price, size) {
        if (typeof id !== "string" || id.length === 0 || size <= 0) {
            throw new BookFault("INVALID_SEND");
        }
        if (this.orders.has(id)) throw new BookFault("DUPLICATE_ORDER_ID");
        if (this.orders.size >= this.maxOrders) throw new BookFault("ORDER_LIMIT");
        this.orders.set(id, {bid, price, size});
        this.add(bid, price, size);
    }

    replace(id, price, size) {
        const order = this.orders.get(id);
        if (!order) throw new BookFault("UNKNOWN_REPLACE");
        if (size < 0) throw new BookFault("NEGATIVE_REPLACE_SIZE");
        this.add(order.bid, order.price, -order.size);
        if (size === 0) {
            this.orders.delete(id);
            return;
        }
        this.add(order.bid, price, size);
        order.price = price;
        order.size = size;
    }

    cancel(id) {
        const order = this.orders.get(id);
        if (!order) throw new BookFault("UNKNOWN_CANCEL");
        this.orders.delete(id);
        this.add(order.bid, order.price, -order.size);
    }

    add(bid, price, size) {
        (bid ? this.bids : this.asks).add(price, size);
    }

    orderCount() {
        return this.orders.size;
    }

    top(output) {
        output.bidLevels = this.bids.top(output.bidPrice, output.bidSize);
        output.askLevels = this.asks.top(output.askPrice, output.askSize);
        output.full = output.bidLevels === output.bidPrice.length &&
            output.askLevels === output.askPrice.length;
        output.midpoint = output.hasBothSides()
            ? 0.5 * (output.bidPrice[0] + output.askPrice[0])
            : NaN;
    }

    static eventOfi(oldBid, oldBidSize, oldAsk, oldAskSize, bid, bidSize, ask, askSize) {
        const bidChange = (bid >= oldBid ? bidSize : 0) - (bid <= oldBid ? oldBidSize : 0);
        const askChange = -(ask <= oldAsk ? askSize : 0) + (ask >= oldAsk ? oldAskSize : 0);
        return bidChange + askChange;
    }
}

class PressureEngine {
  constructor(config, tickSize, sink) {
    if (!Number.isFinite(tickSize) || tickSize <= 0) {
      throw new Error('Invalid instrument tick size');
    }
    this.c = config;
    this.tickSize = tickSize;
    this.sink = sink;
    this.book = new OrderBook(config.maxOrders);
    this.before = new Top(config.levels);
    this.after = new Top(config.levels);
    this.calibration = new RollingCalibration(config.window, config.warmup, config.varianceFloor);
    this.sampleEnds = [];
    this.now = -9223372036854775808n;
    this.lastMbo = -9223372036854775808n;
    this.armed = false;
    this.failed = false;
    this.failure = '';
    this.status = 'WAITING_FOR_SNAPSHOT';
    this.m = null;
  }

  clearCalibration() {
    this.calibration.clear();
    this.sampleEnds.length = 0;
  }

  fail(reason) {
    this.failed = true;
    this.failure = reason;
    this.status = `RELOAD_REQUIRED: ${reason}`;
    this.clearCalibration();
    if (this.m) this.m.flags.add(reason);
  }

  onTime(timestamp) {
    if (typeof timestamp === 'number' && !Number.isSafeInteger(timestamp)) {
      throw new TypeError('Supply exact nanoseconds as a BigInt or an integer string');
    }
    const time = BigInt(timestamp);
    if (time <= 0n) return;
    if (time < this.now) {
      this.fail('TIME_REWIND');
      return;
    }
    if (this.failed) return;
    if (this.now === -9223372036854775808n) {
      this.now = time;
      return;
    }

    const gap = time - this.now > BigInt(this.c.gapResetNanos);
    this.now = time;
    if (!this.armed) return;
    if (!this.m) {
      this.startMinute(time);
      return;
    }
    if (gap) {
      this.m.flags.add('CLOCK_GAP');
      this.accrue(time < this.m.end ? time : this.m.end);
      if (time >= this.m.end) this.finish(time);
      this.clearCalibration();
      this.startMinute(time);
      this.m.flags.add('CLOCK_GAP');
      this.status = 'CLOCK_GAP: REWARMING';
      return;
    }
    while (time >= this.m.end) {
      const end = this.m.end;
      this.accrue(end);
      this.finish(time);
      this.startMinute(end);
    }
    this.accrue(time);
  }

  snapshotEnd() {
    if (this.failed) return;
    if (this.now === -9223372036854775808n) {
      this.status = 'WAITING_FOR_MARKET_TIME';
      return;
    }
    if (this.armed) {
      this.fail('UNEXPECTED_SNAPSHOT_END');
      return;
    }
    this.book.top(this.before);
    this.armed = true;
    this.clearCalibration();
    this.lastMbo = this.now;
    this.startMinute(this.now);
    this.status = 'WARMUP';
  }

  checkBook(top, time) {
    const available = top.availableLevels();
    if (available < this.c.minLevels) this.m.flags.add('INCOMPLETE_BOOK');
    else if (available < this.c.levels) this.m.warnings.add('REDUCED_DEPTH');
    if ((top.locked() || top.crossed()) && this.m.firstQuoteIssueTime === -9223372036854775808n) {
      this.m.firstQuoteIssueTime = time;
      this.m.firstQuoteIssueState = top.quoteState();
      this.m.firstQuoteIssueBid = top.bidPrice[0];
      this.m.firstQuoteIssueAsk = top.askPrice[0];
    }
  }

  startMinute(time) {
    const minute = 60000000000n;
    this.m = new Minute(time / minute * minute, time, this.c.levels);
    this.m.mid(this.before.midpoint);
    this.checkBook(this.before, time);
  }

  accrue(time) {
    const m = this.m;
    if (!m || time <= m.cursor) return;
    const end = time < m.end ? time : m.end;
    const duration = Number(end - m.cursor);
    const top = this.before;
    if (top.locked()) m.lockedNanos += duration;
    if (top.crossed()) m.crossedNanos += duration;

    let freshEnd = m.cursor;
    if (this.lastMbo !== -9223372036854775808n) {
      const expires = this.lastMbo + BigInt(this.c.staleNanos);
      freshEnd = end < expires ? end : expires;
    }
    const freshDuration = Math.max(0, Number(freshEnd - m.cursor));
    if (top.valid(this.c.minLevels) && freshDuration > 0) {
      m.coverage += freshDuration;
      const levels = top.availableLevels();
      let totalDepth = 0;
      for (let rank = 0; rank < levels; rank++) {
        const depth = 0.5 * (top.bidSize[rank] + top.askSize[rank]);
        m.depthTime[rank] += depth * freshDuration;
        m.levelNanos[rank] += freshDuration;
        totalDepth += depth;
      }
      m.sharedDepthTimeSum += totalDepth / levels * freshDuration;
    }
    if (freshEnd < end) m.flags.add('STALE_BOOK');
    this.checkBook(top, m.cursor);
    m.cursor = end;
  }

  send(id, isBid, priceTicks, size) {
    this.mutate(() => this.book.send(id, isBid, priceTicks, size));
  }

  replace(id, priceTicks, size) {
    this.mutate(() => this.book.replace(id, priceTicks, size));
  }

  cancel(id) {
    this.mutate(() => this.book.cancel(id));
  }

  mutate(applyUpdate) {
    if (this.failed) return;
    try {
      applyUpdate();
    } catch (error) {
      this.fail(error.message ?? 'BOOK_ERROR');
      return;
    }
    if (this.now !== -9223372036854775808n) this.lastMbo = this.now;
    this.book.top(this.after);
    if (this.armed && this.m) {
      const prior = this.before;
      const next = this.after;
      this.m.events++;
      this.checkBook(prior, this.now);
      this.checkBook(next, this.now);
      if (next.locked()) this.m.lockedPostEvents++;
      if (next.crossed()) this.m.crossedPostEvents++;
      const levels = Math.min(prior.availableLevels(), next.availableLevels());
      if (prior.valid(this.c.minLevels) && next.valid(this.c.minLevels) && levels >= this.c.minLevels) {
        this.addEvent(prior, next, levels);
      }
      this.m.mid(next.midpoint);
    }
    const previous = this.before;
    this.before = this.after;
    this.after = previous;
  }

  addEvent(prior, next, levels) {
    const m = this.m;
    m.validEvents++;
    m.levelsUsedSum += levels;
    m.levelsUsedMin = Math.min(m.levelsUsedMin, levels);
    m.levelsUsedMax = Math.max(m.levelsUsedMax, levels);
    if (levels < this.c.levels) m.warnings.add('REDUCED_DEPTH');
    const weightMass = this.c.activeWeightMass(levels);
    let weightedFlow = 0;
    let totalDepth = 0;
    for (let rank = 0; rank < levels; rank++) {
      const flow = OrderBook.eventOfi(
        prior.bidPrice[rank], prior.bidSize[rank], prior.askPrice[rank], prior.askSize[rank],
        next.bidPrice[rank], next.bidSize[rank], next.askPrice[rank], next.askSize[rank]
      );
      const weight = this.c.weights[rank] / weightMass;
      m.ofi[rank] += flow;
      m.weightedOfi[rank] += weight * flow;
      weightedFlow += weight * flow;
      const depth = 0.5 * (next.bidSize[rank] + next.askSize[rank]);
      m.depthEvent[rank] += depth;
      m.levelEvents[rank]++;
      m.effectiveWeightSum[rank] += weight;
      totalDepth += depth;
    }
    m.sharedDepthEventSum += totalDepth / levels;
    const second = Math.min(59, Math.max(0, Number((this.now - m.start) / 1000000000n)));
    m.seconds[second] += weightedFlow;
  }

  trade(priceTicks, size, aggressorSign, isOtc) {
    const m = this.m;
    if (!this.armed || this.failed || !m) return;
    if (isOtc) {
      m.otcTrades++;
      return;
    }
    if (!Number.isFinite(priceTicks) || size <= 0) {
      m.badTrades++;
      m.warnings.add('BAD_TRADE_IGNORED');
      return;
    }
    m.trade(priceTicks, size, aggressorSign);
  }
}

class Minute {
    constructor(start, observedFrom, levels) {
        this.start = start;
        this.end = start + 60000000000n;
        this.observedFrom = observedFrom;
        this.cursor = observedFrom;
        this.flags = new Set();
        this.warnings = new Set();
        if (observedFrom > start) this.flags.add("PARTIAL_START");

        this.seconds = new Float64Array(60);
        this.ofi = new Float64Array(levels);
        this.weightedOfi = new Float64Array(levels);
        this.depthTime = new Float64Array(levels);
        this.depthEvent = new Float64Array(levels);
        this.effectiveWeightSum = new Float64Array(levels);
        this.levelEvents = new Float64Array(levels);
        this.levelNanos = new Float64Array(levels);

        this.coverage = 0;
        this.events = 0;
        this.validEvents = 0;
        this.trades = 0;
        this.buySize = 0;
        this.sellSize = 0;
        this.unknownSize = 0;
        this.otcTrades = 0;
        this.badTrades = 0;
        this.levelsUsedSum = 0;
        this.levelsUsedMin = 2147483647;
        this.levelsUsedMax = 0;
        this.lockedPostEvents = 0;
        this.crossedPostEvents = 0;
        this.lockedNanos = 0;
        this.crossedNanos = 0;
        this.firstQuoteIssueTime = -9223372036854775808n;
        this.firstQuoteIssueState = "";
        this.firstQuoteIssueBid = NaN;
        this.firstQuoteIssueAsk = NaN;
        this.sharedDepthEventSum = 0;
        this.sharedDepthTimeSum = 0;
        this.tradeOpen = NaN;
        this.tradeHigh = NaN;
        this.tradeLow = NaN;
        this.tradeClose = NaN;
        this.midOpen = NaN;
        this.midHigh = NaN;
        this.midLow = NaN;
        this.midClose = NaN;
    }

    mid(price) {
        if (!Number.isFinite(price)) return;
        if (!Number.isFinite(this.midOpen)) {
            this.midOpen = price;
            this.midHigh = price;
            this.midLow = price;
        }
        this.midHigh = Math.max(this.midHigh, price);
        this.midLow = Math.min(this.midLow, price);
        this.midClose = price;
    }

    trade(price, size, side) {
        if (!Number.isFinite(this.tradeOpen)) {
            this.tradeOpen = price;
            this.tradeHigh = price;
            this.tradeLow = price;
        }
        this.tradeHigh = Math.max(this.tradeHigh, price);
        this.tradeLow = Math.min(this.tradeLow, price);
        this.tradeClose = price;
        this.trades++;
        if (side > 0) this.buySize += size;
        else if (side < 0) this.sellSize += size;
        else this.unknownSize += size;
    }
}

class RollingCalibration {
    constructor(capacity, minimum, floor) {
        this.data = [];
        this.capacity = capacity;
        this.minimum = minimum;
        this.floor = floor;
    }

    score(value) {
        let count = 0;
        let below = 0;
        let equal = 0;
        let mean = 0;
        let m2 = 0;
        // Recalculate in oldest-to-newest order, as in the original Java loop.
        for (const sample of this.data) {
            count++;
            const delta = sample - mean;
            mean += delta / count;
            m2 += delta * (sample - mean);
            if (sample < value) below++;
            else if (sample === value) equal++;
        }
        const sd = count > 1 ? Math.sqrt(Math.max(0, m2 / (count - 1))) : NaN;
        const percentile = count > 0 ? (below + 0.5 * equal) / count : NaN;
        let status = "READY";
        if (count < this.minimum) status = "WARMUP";
        else if (!Number.isFinite(sd) || sd <= this.floor) status = "FLAT_BASELINE";
        const z = status === "READY" ? (value - mean) / sd : NaN;
        return { count, mean: count > 0 ? mean : NaN, sd, percentile, status, z };
    }

    observe(value) {
        if (!Number.isFinite(value)) throw new Error("Nonfinite sample");
        this.data.push(value);
        if (this.data.length > this.capacity) this.data.shift();
    }

    clear() {
        this.data.length = 0;
    }

    size() {
        return this.data.length;
    }
}

function pressureSign(value) {
    if (!Number.isFinite(value)) return "NA";
    if (value > 0) return "POSITIVE";
    if (value < 0) return "NEGATIVE";
    return "ZERO";
}

function pressureStrength(z) {
    if (!Number.isFinite(z)) return "UNSCORED";
    const magnitude = Math.abs(z);
    if (magnitude < 0.5) return "NEUTRAL";
    if (magnitude < 1) return "MILD";
    if (magnitude < 2) return "ELEVATED";
    if (magnitude < 3) return "STRONG";
    return "EXTREME";
}

PressureEngine.prototype.finish = function (availableNs) {
    const m = this.m;
    const c = this.c;
    const coverage = m.coverage / 60000000000;
    const eventDepth = m.validEvents > 0 ? m.sharedDepthEventSum / m.validEvents : NaN;
    const timeDepth = m.coverage > 0 ? m.sharedDepthTimeSum / m.coverage : NaN;
    let raw = 0;
    for (const weighted of m.weightedOfi) raw += weighted;
    if (m.events === 0) m.flags.add("NO_MBO_EVENTS");
    if (m.validEvents === 0) m.flags.add("NO_VALID_MBO_EVENTS");
    if (coverage < c.minCoverage) m.flags.add("LOW_COVERAGE");
    if (m.levelsUsedMin !== 2147483647 && m.levelsUsedMin !== m.levelsUsedMax) {
        m.warnings.add("VARIABLE_DEPTH");
    }
    const depth = c.depthMode === "EVENT" ? eventDepth : timeDepth;
    if (!(depth > 0)) m.flags.add("ZERO_DEPTH");
    const normalized = depth > 0 ? raw / depth : NaN;
    if (!Number.isFinite(normalized)) m.flags.add("NONFINITE_OFI");

    const valid = m.flags.size === 0 && m.observedFrom === m.start && m.validEvents > 0;
    const score = this.calibration.score(normalized);
    const scoreStatus = valid ? score.status : "INVALID";
    const z = valid ? score.z : NaN;
    const benchmarkReached = score.count >= c.benchmark;
    let stage = "MATURE";
    if (score.count < c.warmup) stage = "WARMUP";
    else if (!benchmarkReached) stage = "PROVISIONAL";

    let net = 0;
    for (const imbalance of m.seconds) net += imbalance;
    let active = 0;
    let aligned = 0;
    for (const imbalance of m.seconds) {
        if (Math.abs(imbalance) > 1e-12) {
            active++;
            if (Math.sign(imbalance) === Math.sign(net)) aligned++;
        }
    }
    const flags = Array.from(m.flags).join("|");
    const hasTrade = Number.isFinite(m.tradeClose);
    const anchorTicks = hasTrade ? m.tradeClose : m.midClose;
    this.sink({
        startNs: m.start, endNs: m.end, availableNs, anchorTicks, z, scoreStatus, valid,
        pressure_z: z,
        normalized_ofi: normalized,
        integrated_raw_ofi: raw,
        normalization_depth: depth,
        shared_depth_time: timeDepth,
        shared_depth_event: eventDepth,
        score_status: scoreStatus,
        calibration_stage: stage,
        benchmark_reached: benchmarkReached,
        flow_direction: pressureSign(normalized),
        deviation_direction: pressureSign(z),
        pressure_strength: pressureStrength(z),
        prior_empirical_percentile: valid ? score.percentile : NaN,
        prior_mean: score.mean,
        prior_sample_sd: score.sd,
        prior_sample_count: score.count,
        baseline_span_minutes: this.sampleEnds.length > 0
            ? Number(m.start - (this.sampleEnds[0] - 60000000000n)) / 60000000000 : NaN,
        data_valid: valid,
        bar_complete: m.observedFrom === m.start,
        valid_book_coverage: coverage,
        quality_flags: flags,
        quality_warnings: Array.from(m.warnings).join("|"),
        levels_used_min: m.validEvents > 0 ? m.levelsUsedMin : NaN,
        levels_used_max: m.validEvents > 0 ? m.levelsUsedMax : NaN,
        levels_used_avg: m.validEvents > 0 ? m.levelsUsedSum / m.validEvents : NaN,
        active_seconds: active,
        direction_persistence: active > 0 && Math.abs(net) > 1e-12 ? aligned / active : NaN,
        mbo_events: m.events,
        valid_mbo_events: m.validEvents,
        trade_count: m.trades,
        bad_trade_count: m.badTrades,
        trade_delta: m.buySize - m.sellSize,
        bubble_price: anchorTicks * this.tickSize,
        bubble_price_source: hasTrade ? "LAST_TRADE" : "MIDPOINT"
    });

    // The closed minute enters the window only after scoring and emission.
    if (valid) {
        this.calibration.observe(normalized);
        this.sampleEnds.push(m.end);
        if (this.sampleEnds.length > c.window) this.sampleEnds.shift();
    }
    const levels = m.validEvents > 0 ? m.levelsUsedMin + "-" + m.levelsUsedMax : "none";
    const flagged = flags ? "; " + flags : "";
    this.status = scoreStatus + " / " + stage + "; prior=" + score.count + "/" + c.benchmark +
        "; levels=" + levels + "; badTrades=" + m.badTrades + flagged +
        "; orders=" + this.book.orderCount() + "; quote-state filter=OFF";
};

// Bookmap formats the decimal representation to one place, rounding ties away
// from zero. Rounding the binary float directly would label 2.55 as +2.5.
function formatBubbleScore(value) {
    const [mantissa, exponent] = Math.abs(value).toExponential().split('e');
    const digits = mantissa.replace('.', '');
    const shift = Number(exponent) + 2 - digits.length;
    let tenths = BigInt(digits);
    if (shift >= 0) {
        tenths *= 10n ** BigInt(shift);
    } else {
        const divisor = 10n ** BigInt(-shift);
        tenths = (tenths + divisor / 2n) / divisor;
    }
    const sign = value < 0 || Object.is(value, -0) ? '-' : '+';
    return sign + String(tenths / 10n) + '.' + String(tenths % 10n);
}

function bubbleLabel(record, config, saveFailed) {
    if (saveFailed) return 'SAVE!';
    if (Number.isFinite(record.z)) {
        const suffix = record.benchmark_reached ? '' : '*';
        return 'Z' + formatBubbleScore(record.z) + suffix;
    }
    if (record.scoreStatus === 'WARMUP') return 'W' + record.prior_sample_count + '/' + config.warmup;
    if (record.scoreStatus === 'FLAT_BASELINE') return 'FLAT';
    const flags = record.quality_flags;
    if (flags.includes('INCOMPLETE_BOOK')) return 'DEPTH';
    if (flags.includes('NO_MBO_EVENTS') || flags.includes('NO_VALID_MBO_EVENTS')) return 'MBO!';
    if (flags.includes('CLOCK_GAP')) return 'GAP';
    if (flags.includes('STALE_BOOK')) return 'STALE';
    if (flags.includes('PARTIAL_START')) return 'START';
    return 'DATA!';
}

// writerAccepted and writerFailed correspond to the optional Bookmap research writer.
function bubbleFor(record, config, writerAccepted = true, writerFailed = false) {
    if (!Number.isFinite(record.anchorTicks)) return null;
    const scored = Number.isFinite(record.z);
    const magnitude = Math.abs(record.z);
    if (writerAccepted && (scored ? magnitude < config.minBubbleZ : !config.showWarmup)) return null;

    const saveFailed = !writerAccepted || writerFailed;
    const diameter = scored && !saveFailed ? Math.trunc(32 + 8 * Math.min(4, magnitude)) : 34;
    let fill = '#6c7784dc';
    if (saveFailed) fill = '#e6a523eb';
    else if (scored && magnitude >= 0.5) fill = record.z > 0 ? '#009676eb' : '#cd3e48eb';
    return {
        timeNs: record.availableNs,
        price: record.bubble_price,
        priceTicks: record.anchorTicks,
        text: bubbleLabel(record, config, saveFailed),
        diameter,
        fill,
        outline: '#ffffff',
        outlineWidth: 1.5
    };
}

// The v1 editor supplies bars only. Register an explicit availability message
// there so adding the file cannot produce a misleading score.
if (typeof indicator === 'function') {
    indicator({
        apiVersion: 1,
        id: 'ofi_pressure',
        name: 'OFI Pressure (order feed required)',
        pane: 'overlay',
        params: [],
        compute: function (data, ta) {
            return {stats: [{
                corner: 'tr',
                color: '#ffd54f',
                text: 'OFI Pressure unavailable. API v1 does not provide individual order updates.'
            }]};
        }
    });
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {EngineConfig, PressureEngine, bubbleFor};
}
