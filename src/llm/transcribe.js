export const MAX_AUDIO_BYTES = 15 * 1024 * 1024;

export async function transcribeAudio({
  buffer,
  mimeType = 'audio/webm',
  filename = 'dictation.webm',
  apiKey,
  endpoint = 'https://api.openai.com/v1/audio/transcriptions',
  model = 'whisper-1',
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Add your OpenAI API key in AI Brains for server transcription, or use Chrome/Edge for built-in browser dictation.');
  }
  if (!buffer || buffer.length === 0) {
    throw new Error('Audio recording is empty.');
  }
  if (buffer.length > MAX_AUDIO_BYTES) {
    throw new Error('Audio recording exceeds the 15 MB limit.');
  }

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'audio/webm' }), filename || 'dictation.webm');
  form.append('model', model || 'whisper-1');

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cleanKey}`,
    },
    body: form,
  });

  const bodyText = await res.text();
  let data = null;
  try { data = JSON.parse(bodyText); } catch { /* ignore */ }
  if (!res.ok) {
    throw new Error(`Transcription error (${res.status}): ${data?.error?.message || bodyText.slice(0, 200)}`);
  }
  return { text: String(data?.text || '').trim() };
}
