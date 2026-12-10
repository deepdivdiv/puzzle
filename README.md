# 🧩 같이 맞추는 퍼즐

사진을 올려 방을 만들고, 초대 링크로 친구들과 실시간으로 함께 맞추는 직소 퍼즐.

- 화면: GitHub Pages (정적 사이트, 빌드 과정 없음)
- 데이터·실시간·이미지: Supabase (무료 요금제)

## 기능
- 방장이 사진을 올리고 조각 수(24~240)를 골라 방 만들기
- 6자리 초대코드 / 초대 링크로 참여 (회원가입 없이 닉네임만)
- 여러 명이 동시에 조각 옮기기 (다른 사람이 잡은 조각은 색 테두리로 표시)
- 이웃 조각·정답 자리에 가까이 놓으면 자동으로 붙음
- 접속자 목록, 맞춘 횟수, 진행률, 완성 시 걸린 시간·순위
- 방장 전용: 다시 섞기, 방 삭제
- 조작: 드래그(조각 이동/화면 이동), 휠·두 손가락(확대/축소), 밑그림 보기

## 처음 설정 (한 번만)
1. Supabase 대시보드 → **SQL Editor** → [supabase/schema.sql](supabase/schema.sql) 내용 전체를 붙여넣고 **Run**
2. Supabase 대시보드 → **Authentication → Sign In / Providers** → **Allow anonymous sign-ins** 켜고 저장
3. Supabase 주소와 공개 키는 [js/config.js](js/config.js)에 있음

## 로컬에서 실행
```
npx serve .
```
(파일을 더블클릭해서 열면 동작하지 않아요. 간단한 웹 서버로 열어야 해요.)

## 파일 구성
| 파일 | 역할 |
|---|---|
| `index.html` | 화면 구성 (홈 / 방) |
| `css/style.css` | 디자인 |
| `js/app.js` | 방 만들기·참여, 실시간 동기화, 끌기·붙이기, 화면 이동 |
| `js/jigsaw.js` | 조각 모양 생성·그리기 |
| `js/config.js` | Supabase 연결 정보 |
| `supabase/schema.sql` | DB 테이블·보안 규칙·함수·이미지 저장소 설정 |
