import { useState, useCallback } from 'react';

export interface AgentEvent {
  type: 'thought' | 'tool_start' | 'tool_end' | 'error' | 'done';
  data: any;
}

export function useAgentStream() {
  const [isBuilding, setIsBuilding] = useState(false);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [error, setError] = useState<string | null>(null);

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

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value);
        const lines = chunk.split('\n\n');

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const eventData = JSON.parse(line.replace('data: ', '')) as AgentEvent;
            
            // Add the event to our state array so the UI can render it live
            setEvents((prev) => [...prev, eventData]);

            // Handle completion or errors
            if (eventData.type === 'error') setError(eventData.data);
            if (eventData.type === 'done') setIsBuilding(false);
          }
        }
      }
    } catch (err: any) {
      setError(err.message);
      setIsBuilding(false);
    }
  }, []);

  return { startBuild, isBuilding, events, error };
}