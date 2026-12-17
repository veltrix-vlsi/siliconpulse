# SiliconPulse

A fast, zero-dependency static website for VLSI notes and an interactive client-side Verilog RTL + testbench simulator.

## Files

- `index.html` — Main SiliconPulse layout with parallel RTL & testbench editors, waveform viewer, and console
- `styles.css` — Responsive dark silicon-grid theme
- `verilog-sim.js` — Client-side Verilog parser and event-driven simulator
- `script.js` — Presets (Full Adder default, 4-Bit Up-Counter, 2:1 Mux), SVG waveform renderer, and live auto-run controls

## Deploy for Free on GitHub Pages

1. Go to <https://github.com/new> and create a new **public** repository (for example, `siliconpulse`).
2. Upload `index.html`, `styles.css`, `verilog-sim.js`, `script.js`, and `README.md`, then click **Commit changes**.
3. Open **Settings** -> **Pages** in that repository.
4. Under **Build and deployment**, set **Source** to **Deploy from a branch**, pick `main` and `/ (root)`, then click **Save**.
5. After about a minute, GitHub will publish your free live URL.
