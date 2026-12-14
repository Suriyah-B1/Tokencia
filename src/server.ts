import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createAgent } from './agent';

const app = express();
app.use(cors());
app.use(express.json());

// Helper function to copy the template
async function bootstrapWorkspace(workspacePath: string) {
  try {
    await fs.access(workspacePath);
  } catch {
    // If folder doesn't exist, copy the template
    console.log(`[Server] Bootstrapping new workspace for ${path.basename(workspacePath)}`);
    const templatePath = path.join(process.cwd(), 'templates', 'expo-blank');
    // Node 16.7+ supports fs.cp
    await fs.cp(templatePath, workspacePath, { recursive: true });
  }
}

app.post('/api/build', async (req, res) => {
  const { task, userId } = req.body;

  if (!task || !userId) return res.status(400).json({ error: 'Missing task or userId' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const workspacePath = path.join(process.cwd(), 'workspaces', userId);
  
  try {
    // 1. Bootstrap the folder with Expo boilerplate before the agent runs!
    await bootstrapWorkspace(workspacePath);

    // 2. Create agent (awaiting the RAG load)
    const agent = await createAgent(workspacePath, (event) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });

    // 3. Run the agent
    const finalState = await agent.run(task);
    
    res.write(`data: ${JSON.stringify({ type: 'done', data: finalState.status })}\n\n`);
    res.end();

  } catch (error: any) {
    res.write(`data: ${JSON.stringify({ type: 'error', data: error.message })}\n\n`);
    res.end();
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Agent Backend running on http://localhost:${PORT}`);
});