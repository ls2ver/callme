# Phone Call (전화) – SillyTavern 확장

채팅(캐릭터)마다 전화번호부가 따로 있고, ElevenLabs 음성으로 실시간 통화하는 확장입니다.

## 설치
1. 이 폴더(`manifest.json`, `index.js`, `style.css`, `README.md`)를 GitHub 저장소 루트에 올립니다.
2. SillyTavern → 확장 → **Install extension** → 저장소 URL 입력.

## 사용
- 입력창 왼쪽 마법봉(확장 메뉴) → **전화**, 또는 확장 설정의 "전화번호부 열기".
- 전화번호부에는 현재 채팅의 캐릭터(그룹이면 멤버 전원)가 자동으로 나오고, **+ 추가**로 인물을 더할 수 있습니다.
- 연락처는 채팅 메타데이터에 저장되어 채팅마다 따로 유지됩니다.
- 📞 버튼 → 연결중 화면 → 실시간 대화 로그. 상대 말 아래에 번역 자막(점선 아래)이 붙고, 상단 CC로 켜고 끕니다.

## 설정
API 프로필(Connection Manager), 캐릭터 말 언어(영/일/한), 내 음성 인식 언어, 자막 언어, ElevenLabs API 키·모델·기본 Voice ID.

## 참고
- 마이크는 HTTPS 또는 localhost에서만 동작합니다. 아니면 텍스트 입력으로 통화하세요.
- ElevenLabs 키는 SillyTavern 설정 파일에 저장됩니다.
