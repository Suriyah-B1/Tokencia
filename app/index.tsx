import { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ScrollView } from 'react-native';
import { Stack } from 'expo-router';
import { useAgentStream } from '../hooks/useAgentStream';

export default function Home() {
  const [prompt, setPrompt] = useState('');
  const { startBuild, isBuilding, events, error } = useAgentStream();

  const handleBuild = () => {
    if (!prompt) return;
    startBuild(prompt, 'user-123'); // Replace with real user ID later
  };

  return (
    <View className="flex-1 bg-white p-6 md:p-12 max-w-4xl mx-auto w-full">
      <Stack.Screen options={{ title: 'App Builder' }} />
      
      <Text className="text-3xl font-bold mb-6 text-gray-900">
        Build Your Mobile App
      </Text>
      
      <View className="flex-row gap-3 mb-8">
        <TextInput 
          value={prompt}
          onChangeText={setPrompt}
          placeholder="e.g., Add a login screen with email and password"
          className="flex-1 border border-gray-300 p-3 rounded-lg text-base"
          editable={!isBuilding}
        />
        <TouchableOpacity 
          onPress={handleBuild} 
          disabled={isBuilding}
          className={`px-6 py-3 rounded-lg justify-center ${isBuilding ? 'bg-blue-300' : 'bg-blue-600'}`}
        >
          <Text className="text-white font-bold text-base">
            {isBuilding ? 'Building...' : 'Build App'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Live Agent Console */}
      <ScrollView className="bg-gray-900 p-5 rounded-xl h-96">
        {events.length === 0 && (
          <Text className="text-gray-500 font-mono">Waiting for instructions...</Text>
        )}
        
        {events.map((ev, i) => (
          <View key={i} className="mb-3">
            <Text className="text-green-400 font-mono text-sm">
              <Text className="text-blue-400 font-bold">[{ev.type.toUpperCase()}]</Text>{' '}
              {typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data)}
            </Text>
          </View>
        ))}
        
        {error && (
          <Text className="text-red-500 font-mono mt-4">Error: {error}</Text>
        )}
      </ScrollView>
    </View>
  );
}