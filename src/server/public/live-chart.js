'use strict';

/* A small canvas candlestick chart: candles [tSec,o,h,l,c,v], volume in its own pane, VWAP and POC
   worked out from the candles shown, order-block zones drawn from the time they formed. */
(function () {
  const C = { grid: '#1d2533', ink: '#eef3fa', muted: '#8e9bb0', up: '#199e70', down: '#e66767', vwap: '#3987e5', poc: '#c98500' };
  const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
  const time = t => timeFmt.format(t * 1000);
  const isGap = c => !(c[5] > 0) && c[1] === c[2] && c[2] === c[3] && c[3] === c[4];

  function setup(canvas) {
    const ratio = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
    }
    const g = canvas.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, w, h);
    g.font = '11px system-ui, sans-serif';
    return { g, w, h };
  }

  class CandleChart {
    constructor(host) {
      this.canvas = document.createElement('canvas');
      this.tip = document.createElement('div');
      this.tip.className = 'tip';
      host.append(this.canvas, this.tip);
      this.data = { candles: [], blocks: [], forming: null, levels: [] };
      this.visible = 100;
      this.offset = 0; // candles hidden to the right of the view
      this.hover = null;
      this.lastDrawMs = 0;
      this.bind();
      new ResizeObserver(() => this.draw()).observe(host);
    }

    bind() {
      let drag = null;
      this.canvas.addEventListener('pointerdown', e => {
        drag = { x: e.clientX, offset: this.offset };
        this.canvas.setPointerCapture(e.pointerId);
      });
      this.canvas.addEventListener('pointerup', () => (drag = null));
      this.canvas.addEventListener('pointerleave', () => {
        this.hover = null;
        this.draw();
      });
      this.canvas.addEventListener('pointermove', e => {
        const x = e.offsetX;
        if (drag) this.offset = drag.offset + Math.round((e.clientX - drag.x) / (this.step || 6));
        this.hover = x;
        this.draw();
      });
      this.canvas.addEventListener('wheel', e => {
        e.preventDefault();
        this.visible = Math.max(20, Math.min(400, Math.round(this.visible * (e.deltaY > 0 ? 1.15 : 0.87))));
        this.draw();
      }, { passive: false });
    }

    latest() {
      this.offset = 0;
      this.draw();
    }

    set(data) {
      this.data = { candles: [], blocks: [], forming: null, ...data };
      this.draw();
    }

    draw() {
      const started = performance.now();
      const { g, w, h } = setup(this.canvas);
      const all = this.data.candles;
      if (!all.length || w < 50) {
        g.fillStyle = C.muted;
        g.fillText('No candles for this session yet.', 12, 24);
        this.tip.textContent = '';
        return;
      }
      // cumulative VWAP over the whole session, not just the visible part
      const vwap = [];
      let pv = 0;
      let vol = 0;
      for (const c of all) {
        pv += ((c[2] + c[3] + c[4]) / 3) * (c[5] || 0);
        vol += c[5] || 0;
        vwap.push(vol > 0 ? pv / vol : null);
      }
      this.offset = Math.max(0, Math.min(this.offset, all.length - 10));
      const end = all.length - this.offset;
      const start = Math.max(0, end - this.visible);
      const view = all.slice(start, end);
      const right = w - 62;
      const volTop = h - 90;
      const volBottom = h - 18;
      const priceH = volTop - 10;
      this.step = right / Math.max(view.length, 40);

      let lo = Infinity;
      let hi = -Infinity;
      for (const c of view) {
        lo = Math.min(lo, c[3]);
        hi = Math.max(hi, c[2]);
      }
      const span = hi - lo || hi * 0.01 || 1;
      // a zone near the price stretches the scale so it can be seen; a far one is left off
      for (const b of this.data.blocks) {
        if (b.bot > lo - span * 0.6 && b.top < hi + span * 0.6) {
          lo = Math.min(lo, b.bot);
          hi = Math.max(hi, b.top);
        }
      }
      const pad = (hi - lo) * 0.05 || 1;
      lo -= pad;
      hi += pad;
      const y = p => 6 + ((hi - p) / (hi - lo)) * priceH;
      const x = i => i * this.step + this.step / 2;

      g.strokeStyle = C.grid;
      g.fillStyle = C.muted;
      g.lineWidth = 1;
      for (let k = 0; k <= 4; k++) {
        const p = lo + ((hi - lo) * k) / 4;
        g.beginPath();
        g.moveTo(0, y(p));
        g.lineTo(right, y(p));
        g.stroke();
        g.fillText(p.toFixed(2), right + 6, y(p) + 4);
      }
      const every = Math.max(1, Math.ceil(70 / this.step));
      for (let i = 0; i < view.length; i += every) g.fillText(time(view[i][0]), x(i) - 14, h - 4);

      g.save();
      g.beginPath();
      g.rect(0, 0, right, h);
      g.clip();

      for (const b of this.data.blocks) {
        let from = view.findIndex(c => c[0] + (this.data.barSec || 180) > b.formedAt);
        if (from < 0) continue;
        const color = b.bull ? C.up : C.down;
        const top = y(b.top);
        const height = Math.max(1, y(b.bot) - top);
        g.globalAlpha = b.status === 'INVALIDATED' || b.status === 'MITIGATED' ? 0.07 : 0.2;
        g.fillStyle = color;
        g.fillRect(x(from) - this.step / 2, top, right, height);
        g.globalAlpha = 1;
        g.strokeStyle = color;
        g.beginPath();
        const edge = b.bull ? top : top + height;
        g.moveTo(x(from) - this.step / 2, edge);
        g.lineTo(right, edge);
        g.stroke();
        g.fillStyle = C.ink;
        g.fillText(`${b.bull ? 'Bull' : 'Bear'} ${b.status}`, x(from) + 4, top + 11);
      }

      const maxVol = Math.max(1, ...view.map(c => c[5] || 0));
      const body = Math.max(1, this.step * 0.65);
      view.forEach((c, i) => {
        if (isGap(c)) {
          // no trades or no data: left empty, with a mark, rather than drawn as a flat candle
          g.fillStyle = C.muted;
          g.fillRect(x(i) - 1, volBottom - 2, 2, 2);
          return;
        }
        const up = c[4] >= c[1];
        const color = up ? C.up : C.down;
        const forming = c[0] === this.data.forming;
        g.strokeStyle = color;
        g.fillStyle = color;
        g.setLineDash(forming ? [3, 2] : []);
        const top = y(Math.max(c[1], c[4]));
        const bh = Math.max(1, y(Math.min(c[1], c[4])) - top);
        g.beginPath();
        g.moveTo(x(i), y(c[2]));
        g.lineTo(x(i), top);
        g.moveTo(x(i), top + bh);
        g.lineTo(x(i), y(c[3]));
        g.stroke();
        if (up || forming) g.strokeRect(x(i) - body / 2, top, body, bh);
        else g.fillRect(x(i) - body / 2, top, body, bh);
        g.setLineDash([]);
        const vh = ((c[5] || 0) / maxVol) * (volBottom - volTop);
        g.globalAlpha = forming ? 0.35 : 0.7;
        g.fillRect(x(i) - body / 2, volBottom - vh, body, vh);
        g.globalAlpha = 1;
      });

      g.strokeStyle = C.vwap;
      g.lineWidth = 2;
      g.beginPath();
      let pen = false;
      view.forEach((_, i) => {
        const v = vwap[start + i];
        if (v === null) return;
        if (pen) g.lineTo(x(i), y(v));
        else g.moveTo(x(i), y(v));
        pen = true;
      });
      g.stroke();

      if (this.data.poc > 0) {
        g.strokeStyle = C.poc;
        g.setLineDash([6, 4]);
        g.beginPath();
        g.moveTo(0, y(this.data.poc));
        g.lineTo(right, y(this.data.poc));
        g.stroke();
        g.setLineDash([]);
      }
      g.lineWidth = 1;
      for (const level of this.data.levels || []) {
        if (!(level.price > lo && level.price < hi)) continue;
        g.strokeStyle = C.muted;
        g.setLineDash([2, 3]);
        g.beginPath();
        g.moveTo(0, y(level.price));
        g.lineTo(right, y(level.price));
        g.stroke();
        g.setLineDash([]);
        g.fillStyle = C.muted;
        g.fillText(`${level.label} ${level.price}`, 4, y(level.price) - 3);
      }

      let i = view.length - 1;
      if (this.hover !== null) {
        i = Math.max(0, Math.min(view.length - 1, Math.floor(this.hover / this.step)));
        g.strokeStyle = C.muted;
        g.beginPath();
        g.moveTo(x(i), 0);
        g.lineTo(x(i), volBottom);
        g.stroke();
      }
      g.restore();
      g.fillStyle = C.muted;
      g.fillText('Volume', 4, volTop + 10);
      const c = view[i];
      this.tip.textContent = isGap(c)
        ? `${time(c[0])}  no trades / no data`
        : `${time(c[0])}  O ${c[1]}  H ${c[2]}  L ${c[3]}  C ${c[4]}  Vol ${Math.round(c[5]).toLocaleString('en-IN')}${c[0] === this.data.forming ? '  (forming)' : ''}`;
      this.lastDrawMs = performance.now() - started;
    }
  }

  /** A single line around zero, for net aggressor volume by minute. */
  function drawLine(canvas, points) {
    const { g, w, h } = setup(canvas);
    if (points.length < 2) {
      g.fillStyle = C.muted;
      g.fillText('Not enough samples yet.', 8, 20);
      return;
    }
    const values = points.map(p => p[1]);
    const lo = Math.min(0, ...values);
    const hi = Math.max(0, ...values);
    const y = v => 12 + ((hi - v) / (hi - lo || 1)) * (h - 30);
    const x = i => (i / (points.length - 1)) * (w - 10) + 5;
    g.strokeStyle = C.grid;
    g.beginPath();
    g.moveTo(0, y(0));
    g.lineTo(w, y(0));
    g.stroke();
    g.strokeStyle = C.vwap;
    g.lineWidth = 2;
    g.beginPath();
    values.forEach((v, i) => (i ? g.lineTo(x(i), y(v)) : g.moveTo(x(i), y(v))));
    g.stroke();
    g.fillStyle = C.muted;
    g.fillText(Math.round(hi).toLocaleString('en-IN'), 4, 10);
    g.fillText(`${time(points[0][0])} – ${time(points[points.length - 1][0])}   now ${Math.round(values[values.length - 1]).toLocaleString('en-IN')}`, 4, h - 4);
  }

  window.LabChart = { CandleChart, drawLine, time };
})();
