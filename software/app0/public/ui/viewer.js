// 图像查看器：缩放 / 平移（滚轮、触控板、双指、双击、键盘）+ 处理前后对比滑块。
// 结果画布本身就是全分辨率图像（data-testid="result"），用 CSS transform 显示，GPU 合成，不重绘。

export class Viewer {
  constructor(root, { zoom = true, labels = ["处理前", "处理后"], onZoom = () => {} } = {}) {
    this.root = root;
    this.zoomable = zoom;
    this.onZoom = onZoom;
    root.classList.add("vw");
    root.innerHTML = `
      <div class="vw-stage"></div>
      <div class="vw-split" hidden>
        <div class="vw-line"></div>
        <button class="vw-grip" type="button" aria-label="拖动对比处理前后" role="slider" aria-valuemin="0" aria-valuemax="100" aria-valuenow="50">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M9 6 3 12l6 6M15 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square"/></svg>
        </button>
        <span class="vw-tag vw-tag-l">${labels[0]}</span>
        <span class="vw-tag vw-tag-r">${labels[1]}</span>
      </div>`;
    this.stage = root.querySelector(".vw-stage");
    this.split = root.querySelector(".vw-split");
    this.grip = root.querySelector(".vw-grip");
    this.s = 1; this.tx = 0; this.ty = 0; this.w = 1; this.h = 1;
    this.splitFrac = 0.5;
    this.compare = false;
    this.ptrs = new Map();
    this._bind();
    this._ro = new ResizeObserver(() => { if (this.fitted) this.fit(); else this.clamp(); this.apply(); });
    this._ro.observe(root);
  }

  // after: canvas/img（显示主体）；before: 可选（canvas/img/ImageData），尺寸会被拉伸到 after 尺寸
  set(after, before = null) {
    this.stage.innerHTML = "";
    this.after = after;
    this.w = after.width || after.naturalWidth; this.h = after.height || after.naturalHeight;
    after.classList.add("vw-img");
    this.stage.append(after);
    this.before = null;
    if (before) this.setBefore(before);
    this.fit();
  }
  setBefore(before) {
    if (this.before) this.before.remove();
    before.classList.add("vw-img", "vw-before");
    before.style.width = this.w + "px"; before.style.height = this.h + "px";
    this.stage.append(before);
    this.before = before;
    this.setCompare(true);
  }
  get hasBefore() { return !!this.before; }

  setCompare(on) {
    this.compare = !!on && !!this.before;
    this.split.hidden = !this.compare;
    if (this.before) this.before.style.display = this.compare ? "" : "none";
    this.root.classList.toggle("vw-comparing", this.compare);
    this.apply();
  }

  get fitScale() {
    const r = this.root.getBoundingClientRect();
    return Math.min(r.width / this.w, r.height / this.h) || 1;
  }
  fit() {
    const r = this.root.getBoundingClientRect();
    this.s = this.fitScale;
    this.tx = (r.width - this.w * this.s) / 2;
    this.ty = (r.height - this.h * this.s) / 2;
    this.fitted = true;
    this.apply();
  }
  zoomTo(s, cx, cy) {
    const r = this.root.getBoundingClientRect();
    if (cx == null) { cx = r.width / 2; cy = r.height / 2; }
    const min = this.fitScale * 0.98, max = Math.max(8, this.fitScale * 2);
    s = Math.min(max, Math.max(min, s));
    this.tx = cx - (cx - this.tx) * (s / this.s);
    this.ty = cy - (cy - this.ty) * (s / this.s);
    this.s = s;
    this.fitted = Math.abs(s - this.fitScale) < 1e-3;
    if (this.fitted) return this.fit();
    this.clamp();
    this.apply();
  }
  zoomBy(f, cx, cy) { this.zoomTo(this.s * f, cx, cy); }
  oneToOne(cx, cy) { this.zoomTo(1 / (window.devicePixelRatio || 1), cx, cy); }
  pan(dx, dy) { this.tx += dx; this.ty += dy; this.fitted = false; this.clamp(); this.apply(); }

  clamp() {
    const r = this.root.getBoundingClientRect();
    const iw = this.w * this.s, ih = this.h * this.s;
    if (iw <= r.width) this.tx = (r.width - iw) / 2;
    else this.tx = Math.min(0, Math.max(r.width - iw, this.tx));
    if (ih <= r.height) this.ty = (r.height - ih) / 2;
    else this.ty = Math.min(0, Math.max(r.height - ih, this.ty));
  }

  apply() {
    const t = `translate(${this.tx}px, ${this.ty}px) scale(${this.s})`;
    this.stage.style.transform = t;
    this.stage.style.width = this.w + "px";
    this.stage.style.height = this.h + "px";
    this.stage.classList.toggle("vw-pixel", this.s * (window.devicePixelRatio || 1) >= 2.5);
    if (this.compare) {
      const r = this.root.getBoundingClientRect();
      const sx = this.splitFrac * r.width;
      const ix = (sx - this.tx) / this.s; // 视口分割线在图像坐标中的位置
      const right = Math.max(0, Math.min(this.w, this.w - ix));
      this.before.style.clipPath = `inset(0 ${right}px 0 0)`;
      this.split.style.setProperty("--x", sx + "px");
      this.grip.setAttribute("aria-valuenow", Math.round(this.splitFrac * 100));
    }
    this.onZoom(this.s / (1 / (window.devicePixelRatio || 1)));
  }

  _local(e) {
    const r = this.root.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  _bind() {
    const root = this.root;
    // 对比滑块
    let dragSplit = false;
    const moveSplit = (e) => {
      const r = root.getBoundingClientRect();
      this.splitFrac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      this.apply();
    };
    this.split.addEventListener("pointerdown", (e) => {
      if (!e.target.closest(".vw-grip, .vw-line")) return;
      dragSplit = true; this.split.setPointerCapture(e.pointerId); moveSplit(e); e.stopPropagation(); e.preventDefault();
      root.classList.add("vw-dragging-split");
    });
    this.split.addEventListener("pointermove", (e) => { if (dragSplit) moveSplit(e); });
    const endSplit = () => { dragSplit = false; root.classList.remove("vw-dragging-split"); };
    this.split.addEventListener("pointerup", endSplit);
    this.split.addEventListener("pointercancel", endSplit);
    this.grip.addEventListener("keydown", (e) => {
      const d = e.key === "ArrowLeft" ? -0.05 : e.key === "ArrowRight" ? 0.05 : 0;
      if (!d) return;
      this.splitFrac = Math.min(1, Math.max(0, this.splitFrac + d)); this.apply();
      e.preventDefault(); e.stopPropagation();
    });

    // 不可缩放模式（首屏样片）：点哪儿分割线就到哪儿
    if (!this.zoomable) {
      root.addEventListener("pointerdown", (e) => {
        if (!this.compare) return;
        dragSplit = true; this.split.setPointerCapture(e.pointerId); moveSplit(e);
        root.classList.add("vw-dragging-split");
      });
      root.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse" && !dragSplit && this.compare && root.dataset.follow === "1") moveSplit(e); });
      return;
    }

    root.addEventListener("wheel", (e) => {
      e.preventDefault();
      const [x, y] = this._local(e);
      const k = e.ctrlKey ? 0.012 : 0.0018; // 触控板捏合会带 ctrlKey
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      this.zoomBy(Math.exp(-dy * k), x, y);
    }, { passive: false });

    let last = null, pinch = null, moved = 0;
    root.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      root.setPointerCapture(e.pointerId);
      this.ptrs.set(e.pointerId, this._local(e));
      moved = 0;
      if (this.ptrs.size === 2) {
        const [a, b] = [...this.ptrs.values()];
        pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s: this.s, cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2 };
      } else last = this._local(e);
      root.classList.add("vw-grabbing");
    });
    root.addEventListener("pointermove", (e) => {
      if (!this.ptrs.has(e.pointerId)) return;
      const p = this._local(e);
      this.ptrs.set(e.pointerId, p);
      if (this.ptrs.size >= 2 && pinch) {
        const [a, b] = [...this.ptrs.values()];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
        this.tx += cx - pinch.cx; this.ty += cy - pinch.cy; pinch.cx = cx; pinch.cy = cy;
        this.zoomTo(pinch.s * d / pinch.d, cx, cy);
      } else if (last) {
        moved += Math.abs(p[0] - last[0]) + Math.abs(p[1] - last[1]);
        this.pan(p[0] - last[0], p[1] - last[1]);
        last = p;
      }
    });
    const up = (e) => {
      this.ptrs.delete(e.pointerId);
      if (this.ptrs.size < 2) pinch = null;
      if (this.ptrs.size === 1) last = [...this.ptrs.values()][0]; else last = null;
      if (!this.ptrs.size) root.classList.remove("vw-grabbing");
    };
    root.addEventListener("pointerup", up);
    root.addEventListener("pointercancel", up);

    // 双击（鼠标）/ 双击（触摸）：适应 ↔ 放大
    let lastTap = 0;
    const dbl = (x, y) => {
      if (this.fitted || this.s < this.fitScale * 1.05) this.zoomTo(Math.max(this.fitScale * 2.5, 1 / (window.devicePixelRatio || 1)), x, y);
      else this.fit();
    };
    root.addEventListener("dblclick", (e) => { const [x, y] = this._local(e); dbl(x, y); });
    root.addEventListener("pointerup", (e) => {
      if (e.pointerType !== "touch" || moved > 10) return;
      const now = performance.now();
      if (now - lastTap < 300) { const [x, y] = this._local(e); dbl(x, y); lastTap = 0; } else lastTap = now;
    });

    root.addEventListener("keydown", (e) => {
      if (e.target.closest(".vw-grip")) return;
      const step = 60;
      const map = {
        "+": () => this.zoomBy(1.25), "=": () => this.zoomBy(1.25), "-": () => this.zoomBy(0.8), "_": () => this.zoomBy(0.8),
        "0": () => this.fit(), "1": () => this.oneToOne(),
        ArrowLeft: () => this.pan(step, 0), ArrowRight: () => this.pan(-step, 0), ArrowUp: () => this.pan(0, step), ArrowDown: () => this.pan(0, -step),
      };
      const fn = map[e.key];
      if (fn && !e.metaKey && !e.ctrlKey && !e.altKey) { fn(); e.preventDefault(); }
    });
  }
}
