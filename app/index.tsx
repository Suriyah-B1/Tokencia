import React from 'react';
import { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ScrollView, Platform } from 'react-native';
import { Stack } from 'expo-router';
import { useAgentStream } from '../hooks/useAgentStream';

export default function Home() {
  const [prompt, setPrompt] = useState('');
  const { startBuild, isBuilding, events, error, previewUrl, previewKey } = useAgentStream();

  const handleBuild = () => {
    if (!prompt) return;
    startBuild(prompt, 'user-123');
  };

    return (
    <View style={{ flex: 1, height: '100vh' as any, padding: 16, backgroundColor: 'white' }}>
      <Stack.Screen options={{ title: 'Tokencia App Builder' }} />

      {/* Top Bar */}
      <View className="flex-row gap-3 mb-4">
        <TextInput
          value={prompt}
          onChangeText={setPrompt}
          placeholder="e.g., Add a login screen with email and password"
          className="flex-1 border border-gray-300 p-3 rounded-lg"
          editable={!isBuilding}
        />
        <TouchableOpacity
          onPress={handleBuild}
          disabled={isBuilding}
          className={`px-6 py-3 rounded-lg justify-center ${isBuilding ? 'bg-blue-300' : 'bg-blue-600'}`}
        >
          <Text className="text-white font-bold">
            {isBuilding ? 'Building...' : 'Build App'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Main Split View */}
      <View style={{ flex: 1, flexDirection: 'row', gap: 16 }}>
        {/* Left: Agent Console */}
        <ScrollView style={{ flex: 1, backgroundColor: '#111827', borderRadius: 12, padding: 16 }}>
          {events.length === 0 && (
            <Text className="text-gray-500 font-mono">Waiting for instructions...</Text>
          )}
          {events.map((ev, i) => (
            <View key={i} className="mb-2">
              <Text className="text-green-400 font-mono text-xs">
                <Text className="text-blue-400 font-bold">[{ev.type.toUpperCase()}]</Text>{' '}
                {typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data)}
              </Text>
            </View>
          ))}
          {error && <Text className="text-red-500 font-mono mt-4">Error: {error}</Text>}
        </ScrollView>

        {/* Right: Live Mobile App Preview */}
        <View style={{ flex: 1, borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 12, overflow: 'hidden', backgroundColor: '#f3f4f6' }}>
          {previewUrl && Platform.OS === 'web' ? (
            React.createElement('iframe' as any, {
              key: previewKey,
              src: `${previewUrl}?v=${previewKey}`,
              style: {
                width: '100%',
                height: '100%',
                border: 'none',
                backgroundColor: '#fff',
              },
              title: 'App Preview',
            })
          ) : (
            <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
              <Text className="text-gray-500">
                {isBuilding ? 'Starting preview server...' : 'Preview will appear here'}
              </Text>
            </View>
          )}
        </View>
      </View>
    </View>
  );
}