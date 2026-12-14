import { Stack } from 'expo-router';
import '../global.css'; // Make sure this path matches your global CSS

export default function RootLayout() {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
    </Stack>
  );
}