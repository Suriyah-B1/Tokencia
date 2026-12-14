import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createAgent } from './agent';
import { PreviewManager } from './preview/preview-manager';

const app = express();
app.use(cors());
app.use(express.json());

const previewManager = new PreviewManager();

async function bootstrapWorkspace(workspacePath: string) {
  const templatePath = path.join(process.cwd(), 'templates', 'expo-blank');

  let needsCopy = false;
  try {
    await fs.access(path.join(workspacePath, 'package.json'));
  } catch {
    needsCopy = true;
  }

  if (needsCopy) {
    console.log(`[Server] Bootstrapping workspace for ${path.basename(workspacePath)}`);
    await fs.rm(workspacePath, { recursive: true, force: true });
    await fs.mkdir(workspacePath, { recursive: true });
    await fs.cp(templatePath, workspacePath, { recursive: true });
  } else {
    await fs.cp(templatePath, workspacePath, {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
  }

  // Remove old broken node_modules junction if it exists
  const workspaceNodeModules = path.join(workspacePath, 'node_modules');
  try {
    const stat = await fs.lstat(workspaceNodeModules);
    if (stat.isSymbolicLink()) {
      const [actualTarget, expectedTarget] = await Promise.all([
        fs.realpath(workspaceNodeModules),
        fs.realpath(path.join(process.cwd(), 'node_modules')),
      ]);

      if (path.resolve(actualTarget) !== path.resolve(expectedTarget)) {
        console.log(`[Server] Removing broken node_modules symlink...`);
        await fs.rm(workspaceNodeModules, { recursive: true, force: true });
      }
    }
  } catch {
    // No node_modules exists, which is fine
  }
}

app.post('/api/build', async (req, res) => {
  const { task, userId } = req.body;
  if (!task || !userId) {
    return res.status(400).json({ error: 'Missing task or userId' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const workspacePath = path.join(process.cwd(), 'workspaces', userId);

  try {
    await bootstrapWorkspace(workspacePath);

    res.write(`data: ${JSON.stringify({ type: 'thought', data: 'Starting live preview server...' })}\n\n`);
    const previewUrl = await previewManager.startPreview(userId, workspacePath);
    res.write(`data: ${JSON.stringify({ type: 'preview_ready', data: { url: previewUrl } })}\n\n`);

    const agent = await createAgent(workspacePath, (event) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });

    const finalState = await agent.run(task);
    res.write(`data: ${JSON.stringify({ type: 'done', data: { status: finalState.status, previewUrl } })}\n\n`);
    res.end();
  } catch (error: any) {
    res.write(`data: ${JSON.stringify({ type: 'error', data: error.message })}\n\n`);
    res.end();
  }
});

app.post('/api/preview/stop', (req, res) => {
  const { userId } = req.body;
  if (userId) previewManager.stopPreview(userId);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`🚀 Agent Backend running on http://localhost:${PORT}`);
});

process.on('SIGINT', () => {
  previewManager.stopAll();
  server.close(() => process.exit(0));
});