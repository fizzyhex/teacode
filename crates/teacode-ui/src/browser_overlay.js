  // --- Overlay detection ---
  // A short description of a large overlay (modal dialog, consent wall) covering the page,
  // e.g. `dialog "Cookie consent" #cc`, or "" when nothing covers it. browser.rs injects this
  // file into every tab; packages/daemon/src/__tests__/browser-and-tabs.test.ts runs it on a stub DOM.
  const tcOverlay = () => {
    try {
      const vw = innerWidth;
      const vh = innerHeight;
      if (!(vw > 0 && vh > 0)) return "";
      const share = (r) => {
        const w = Math.min(r.right, vw) - Math.max(r.left, 0);
        const h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
        return w > 0 && h > 0 ? (w * h) / (vw * vh) : 0;
      };
      const isModal = (el) => {
        if (el.getAttribute("aria-modal") === "true") return true;
        if (el.tagName !== "DIALOG") return false;
        try {
          return el.matches(":modal");
        } catch (_) {
          return el.hasAttribute("open");
        }
      };
      // A modal counts from a tenth of the viewport; any other element must be a raised,
      // positioned layer with text that covers most of it (not the page's own content).
      const covers = (el) => {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < 0.05) return false;
        const f = share(el.getBoundingClientRect());
        if (isModal(el)) return f >= 0.1;
        const raised = (cs.position === "fixed" || cs.position === "absolute") && parseInt(cs.zIndex, 10) >= 10;
        return (
          raised &&
          f >= 0.5 &&
          String(el.innerText || "").trim().length > 0 &&
          !el.querySelector("main, [role=main]")
        );
      };
      const clean = (s, n) => {
        const t = String(s || "").replace(/[\s|]+/g, " ").trim();
        return t.length > n ? t.slice(0, n) + "..." : t;
      };
      const describe = (el) => {
        const role = el.getAttribute("role") || (el.tagName === "DIALOG" ? "dialog" : "overlay");
        let label = clean(el.getAttribute("aria-label"), 40);
        const by = el.getAttribute("aria-labelledby");
        if (!label && by) {
          label = clean(
            by
              .split(/\s+/)
              .map((id) => (document.getElementById(id) || {}).textContent)
              .join(" "),
            40,
          );
        }
        if (!label) label = clean(el.innerText, 40);
        const id = el.id && /^[\w-]{1,30}$/.test(el.id) ? " #" + el.id : "";
        return role + (label ? ' "' + label + '"' : "") + id;
      };
      const points = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
      for (const [px, py] of points) {
        let el = document.elementFromPoint(vw * px, vh * py);
        while (el && el !== document.body && el !== document.documentElement) {
          if (covers(el)) return describe(el);
          el = el.parentElement;
        }
      }
    } catch (_) {}
    return "";
  };

