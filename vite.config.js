import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

/**
 * Automatically launches the local GVHMR / HMR 2.0 SMPL sidecar (port 8001)
 * whenever OpenDMS starts (via run.bat or npm run dev), if .\models\GVHMR\.venv is installed.
 */
function autoStartGvhmrSidecar() {
  let sidecarProc = null;

  const isPortInUse = (port) =>
    new Promise((resolve) => {
      const sock = net.createConnection({ port, host: '127.0.0.1' });
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => { sock.destroy(); resolve(false); });
    });

  return {
    name: 'opendms-auto-gvhmr-sidecar',
    async configureServer(server) {
      const root = process.cwd();
      const venvPython = path.join(root, 'models', 'GVHMR', '.venv', 'Scripts', 'python.exe');
      const sidecarScript = path.join(root, 'scripts', 'gvhmr_sidecar.py');
      if (!fs.existsSync(venvPython) || !fs.existsSync(sidecarScript)) return;

      const alreadyRunning = await isPortInUse(8001);
      if (alreadyRunning) {
        console.log('[OpenDMS] GVHMR Sidecar already running on http://localhost:8001');
        return;
      }

      console.log('[OpenDMS] Auto-starting local GVHMR / SMPL Sidecar on http://localhost:8001 ...');
      sidecarProc = spawn(venvPython, [sidecarScript], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      sidecarProc.stdout?.on('data', (d) => process.stdout.write(`[GVHMR] ${d}`));
      sidecarProc.stderr?.on('data', (d) => process.stderr.write(`[GVHMR] ${d}`));

      const cleanup = () => {
        if (sidecarProc && !sidecarProc.killed) {
          try { sidecarProc.kill(); } catch {}
          sidecarProc = null;
        }
      };
      server.httpServer?.once('close', cleanup);
      process.once('exit', cleanup);
      process.once('SIGINT', cleanup);
    }
  };
}

export default defineConfig({
  plugins: [autoStartGvhmrSidecar()],
  server: {
    port: 3000,
    open: true
  },
  optimizeDeps: {
    exclude: ['@dimforge/rapier3d-compat']
  }
});
