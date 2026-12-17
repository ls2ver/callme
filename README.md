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


### TTS 설정
전화 확장은 별도 TTS API를 호출하지 않습니다. SillyTavern의 Extensions → TTS에서 TTS를 활성화하고, 사용 중인 공급자와 캐릭터별 Voice Map을 설정하세요. 통화 응답은 해당 캐릭터의 음성 맵을 사용하며, 수동 NPC는 기본 음성을 사용합니다.


## 전화번호부 동작
- 단일 채팅에서는 현재 선택된 캐릭터 카드만 표시합니다.
- 그룹 채팅에서는 현재 그룹의 멤버 카드만 표시합니다.
- 직접 추가한 NPC는 전화번호부에 함께 표시되며, 전화번호부의 `+ NPC 추가` 버튼으로 빠르게 등록할 수 있습니다.
- NPC 자동 추출은 캐릭터 시트 형식이 제각각이라 임의로 이름을 추측하지 않으며, 수동 등록 방식으로 제공합니다.
