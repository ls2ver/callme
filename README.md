# SillyTavern Phone Call Beta

Voice calls with RP characters and manually added NPCs.

## Beta setup
1. Install/update this extension from this repository.
2. Open Extensions → Phone Call Beta.
3. Choose the LLM connection profile used for calls.
4. Add your ElevenLabs API key, a TTS Voice ID, and choose your TTS model ID.
5. Keep the STT model as `scribe_v3_live` for multilingual mixed-language transcription.
6. Choose the language the character should speak in.

## Notes
- The phonebook imports all character cards currently loaded in SillyTavern.
- Contact display name, character identity label, and avatar URL can be customized.
- TTS uses the ElevenLabs streaming endpoint.
- STT uses Scribe v3 Live multilingual mode. Korean and English can be mixed in one utterance; speech is transcribed in the language spoken, not translated.
- The API key is stored in local SillyTavern extension settings and is used in the browser to request a single-use Scribe token. This is convenient for a personal local setup, but a private server-side token broker is safer if the extension is exposed to other users.
- This is a beta. Browser microphone permissions, HTTPS/localhost requirements, and ElevenLabs plan/model availability apply.
