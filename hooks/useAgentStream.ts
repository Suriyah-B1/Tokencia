import { useState, useCallback } from 'react';

export interface AgentEvent {
  type: 'thought' | 'tool_start' | 'tool_end' | 'error' | 'done' | 'preview_ready';
  data: any;
}

export function useAgentStream() {
  const [isBuilding, setIsBuilding] = useState(false);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewKey, setPreviewKey] = useState(0);

  const startBuild = useCallback(async (task: string, userId: string) => {
    setIsBuilding(true);
    setEvents([]);
    setError(null);

    try {
      const response = await fetch('http://localhost:3000/api/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task, userId }),
      });

      if (!response.ok) throw new Error('Failed to connect to backend');
      if (!response.body) throw new Error('No readable stream available');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';

      const processEvent = (eventData: AgentEvent) => {
        setEvents((prev) => [...prev, eventData]);

        if (eventData.type === 'preview_ready' && eventData.data?.url) {
          setPreviewUrl(eventData.data.url);
        }
        if (eventData.type === 'error') setError(eventData.data);
        if (eventData.type === 'done') {
          setIsBuilding(false);
          setTimeout(() => setPreviewKey((k) => k + 1), 2500);
        }
      };

      const processBuffer = () => {
        const eventBlocks = sseBuffer.split(/\r?\n\r?\n/);
        sseBuffer = eventBlocks.pop() ?? '';

        eventBlocks.forEach((block) => {
          const dataLine = block
            .split(/\r?\n/)
            .find((line) => line.startsWith('data: '));

          if (dataLine) {
            processEvent(JSON.parse(dataLine.slice(6)) as AgentEvent);
          }
        });
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          sseBuffer += decoder.decode();
          processBuffer();
          break;
        }

        sseBuffer += decoder.decode(value, { stream: true });
        processBuffer();
      }
    } catch (err: any) {
      setError(err.message);
      setIsBuilding(false);
    }
  }, []);

  return { startBuild, isBuilding, events, error, previewUrl, previewKey };
}