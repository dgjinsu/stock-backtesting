# 적립식 백테스트

"지난 5년간 QLD를 매달 200만원씩 샀다면 지금 평단가는?" 같은 질문에 답하는 웹 화면.
종목, 기간, 주기(매일·매주·매월), 금액을 고르면 평단가, 수익률, 평가금과 그래프를 보여 준다.

**v1(F-01~F-10)을 만들었다** (2026-11-25). 내 PC에서 켜서 쓰는 웹 화면이고, 데스크톱 브라우저용이다. 배포(8단계)와 v2 기능은 아직이다.

- 화면 시안: [Design 캔버스](https://claude.ai/artifact/Nvxz1FH9bYPKwinAibsZmr) (비공개). "v1" 페이지가 먼저 만들 화면, "v2" 페이지가 그다음 화면이다. 겉모습(색·글꼴·틀·부품 모양)은 [리디자인 캔버스](https://claude.ai/artifact/Ro5VPSsc1bAFiXgU8A4drM)의 "B 나이트 데스크"를 따른다.
- 개발 현황판: [적립식 백테스트 개발 현황](https://claude.ai/artifact/4qzSDxqhz7o8zoeF2CvucF) (비공개). 단계·이슈·PR·리뷰를 이어서 기록한다.
- 결정 보드: [개발 결정 보드](https://claude.ai/artifact/JaxQyqXbXZLdmN4houmWh5) (비공개). 개발하면서 Claude가 정한 것과 사용자가 할 일.

## 실행

필요한 것: Windows, Python 3.12 이상, 인터넷 (주가를 Yahoo Finance에서 받는다). 파이썬이 없으면 아래 "exe로 쓰기".

1. 저장소 폴더의 `실행.bat`을 더블클릭한다.
   - 처음 한 번은 `.venv`를 만들고 필요한 라이브러리를 깐다 (1~2분).
   - 서버가 켜지면 브라우저가 `http://127.0.0.1:8010`을 연다. 검은 명령 창을 닫으면 서버도 꺼진다.
2. 명령으로 켜려면:

```powershell
.\.venv\Scripts\python -m src.main --open
```

환경변수로 바꿀 수 있는 것: `HOST`(기본 127.0.0.1), `PORT`(기본 8010), `DATA_DIR`(캐시 폴더. 주가는 그 아래 `prices/`에 저장).

- 캐시 폴더 기본값: 소스로 켜면 저장소의 `data`, exe로 켜면 `%LOCALAPPDATA%\stock-backtesting`이다. `DATA_DIR`이 상대 경로면 소스 실행은 저장소 폴더, exe는 exe가 있는 폴더 기준이다.
- 8010 포트를 이미 쓰고 있을 때 (`실행.bat`, `--open`, exe처럼 브라우저를 여는 실행):
  - 이 앱이 이미 켜져 있으면 서버를 하나 더 켜지 않고 브라우저만 연다.
  - 다른 프로그램이 쓰고 있으면 8011~8019 중 빈 포트로 켠다. 주소는 명령 창에 찍힌다.
  - `PORT`를 직접 줬거나 8010~8019가 다 찼으면 안내를 남기고 끝난다.
- `--open` 없이 켜면(`python -m src.main`) 정한 포트만 쓴다. exe는 인자 없이 켜도 브라우저를 열고, `--no-open`을 붙이면 열지 않는다.

## exe로 쓰기

파이썬을 깔지 않은 Windows PC에서는 `stock-backtesting.exe` 하나로 쓴다. 개인 프로젝트이고, 주가는 Yahoo Finance의 비공식 데이터이며, 결과는 투자 권유가 아니다.

1. `stock-backtesting.exe`를 아무 폴더에 두고 더블클릭한다.
   - 검은 창이 뜨고 주소·캐시 폴더가 찍힌 뒤 브라우저가 열린다. 처음 켤 때는 몇 초 걸린다 (exe 안의 파일을 임시 폴더에 푼다).
   - 이 검은 창이 서버다. 창을 닫으면 서버도 꺼진다. 켤 때 푼 임시 폴더(`%TEMP%\_MEI…`)도 이때 지워진다. 작업 관리자로 강제로 끝내면 그 폴더가 남으니, 남았으면 지워도 된다.
   - 켜지 못하면 까닭을 창에 남기고 "Enter를 누르면 창을 닫습니다"에서 기다린다.
2. 처음 켜면 Windows가 막을 수 있다. 코드 서명을 하지 않아서다.
   - "Windows의 PC 보호" 창(SmartScreen)이 뜨면 **추가 정보** → **실행**을 누른다.
   - 백신이 PyInstaller로 만든 exe를 잘못 잡을 수 있다. 직접 빌드했거나 믿을 수 있는 곳에서 받은 exe만 허용한다.
3. 주가를 Yahoo에서 받으니 인터넷이 필요하다. 한 번 받은 종목은 6시간 안에 다시 받지 않고, 인터넷이 끊겨도 저장본으로 계산한다 (노란 알림).

- 캐시: `%LOCALAPPDATA%\stock-backtesting\prices\`에 종목마다 파일 하나. exe를 어디 두든 같은 캐시를 쓴다. 지워도 다음 계산 때 다시 받는다. 탐색기 주소 칸에 `%LOCALAPPDATA%\stock-backtesting`을 넣으면 열린다. exe를 지울 때 이 폴더도 지우면 남는 것이 없다.
- 포트: 위 "실행"과 같다. 이미 켜져 있을 때 다시 더블클릭하면 서버를 하나 더 켜지 않고 브라우저만 연다. 8010을 다른 프로그램이 쓰고 있으면 8011~8019 중 빈 포트로 켠다.
- 바꿀 것이 있으면 `HOST`, `PORT`, `DATA_DIR` 환경변수를 주고 켠다. `--no-open`을 붙이면 브라우저를 열지 않는다.
- exe 옆의 `THIRD-PARTY-NOTICES.txt`는 exe에 묶인 라이브러리(Python, FastAPI, uvicorn, httpx, Chart.js 등)의 라이선스 고지다. exe를 나눠 줄 때 같이 준다.

### 직접 빌드하기

Windows에서 저장소 루트에서 한다. 빌드 도구(PyInstaller)는 개발 도구와 따로 `requirements-build.txt`에 있고, 빌드 전용 venv(`.venv-build`)에 깐다. 개발용 `.venv`에는 pytest 같은 도구가 있어 exe에 엉뚱한 라이브러리가 묶일 수 있어서, 빌드 스크립트는 개발 도구가 보이면 멈춘다.

```powershell
python -m venv .venv-build
.\.venv-build\Scripts\python -m pip install -r requirements-build.txt
.\.venv-build\Scripts\python scripts\build_exe.py
```

- `dist\stock-backtesting.exe`(약 16MB)와 `dist\THIRD-PARTY-NOTICES.txt`가 생긴다. 30초쯤 걸린다.
- 빌드 뒤에 exe를 빈 포트·임시 캐시 폴더로 켜서 화면·API가 뜨는지 확인한다 (Yahoo는 부르지 않는다). 건너뛰려면 `--skip-smoke`.
- exe에는 빌드한 venv의 파이썬이 묶인다. `build\`와 `dist\`는 커밋하지 않는다.

## 사용법

처음 열면 예시 조건(QQQ·QLD, 5년, 매월 1일 200만원)이 채워져 있어 바로 **계산하기**를 누르면 된다.

1. **종목**: 검색 칸에 코드나 영문 이름을 쓰면 0.3초 뒤 목록이 나온다. ↑↓로 고르고 Enter. 목록에 없어도 코드를 그대로 쓰고 Enter를 누르면 넣는다. 한국 종목은 `005930.KS`(코스피), `035720.KQ`(코스닥)처럼. 8개까지.
2. **기간**: 시작일·끝날짜를 고르거나 1·3·5·10년·전체 버튼. "전체"는 종목마다 상장일부터.
3. **주기**: 매일·매주(요일)·매월(날짜, 말일). 휴장일이면 다음 거래일, 달(주)을 넘기면 그 달(주)의 마지막 거래일에 산다.
4. **금액**: 종목마다 매번 넣는 돈. 원화나 달러. 달러 종목을 원화로 사면 그날 환율로 바꿔 산다.
5. **고급 설정**: 소수점 매수(기본) 또는 정수 주만(남는 돈은 다음 매수에 보탬), 수수료 %(환전 비용도 여기에).
6. **계산하기**. 결과:
   - 종목 카드: 평단가, 수익률, 연환산(XIRR), 투자금·평가금·손익, 최고·최저 수익률, 평가금 최고점 대비
   - 비교 표, 그래프 3개(평가금·투자금 / 수익률 / 주가·평단가), 매수 내역
7. **공유**: 조건이 주소에 담긴다. "링크 복사"로 보낸 주소를 열면 같은 조건으로 바로 계산한다. 주소가 `127.0.0.1`이라 받는 사람 PC에서도 이 앱이 켜져 있어야 열린다 (배포는 8단계).
8. **CSV**: 결과 위 [CSV] 또는 매수 내역의 [CSV 내려받기]. 모든 종목의 매수 내역이 엑셀에서 한글이 깨지지 않게 저장된다.

## 데이터와 한계

- 주가는 Yahoo Finance의 비공식 일별 종가다. 받은 주가는 `data/prices/`(exe는 `%LOCALAPPDATA%\stock-backtesting\prices\`)에 저장하고 6시간 안에는 다시 받지 않는다. Yahoo가 실패하면 저장본으로 계산하고 노란 알림으로 알린다.
- 주식 분할은 반영한다. 배당은 반영하지 않는다. 세금은 반영하지 않는다 (v2에서 해외주식 양도세 어림값을 더한다).
- 과거 데이터로 계산한 결과이며 투자 권유가 아니다.

## 문서

| 문서 | 내용 |
|---|---|
| [기능 명세서](docs/1_기능명세서.md) | 무엇을 만드나, v1 기능 F-01~F-10, v2 기능 F-11~F-23, 화면 구성과 흐름, 비기능 요구 |
| [계산 규칙](docs/2_계산규칙.md) | 매수일, 환율, 평단가, 수익률·XIRR 공식과 기준값. 9절은 v2 지표와 전략 |
| [아키텍처](docs/3_아키텍처.md) | 언어·기술 선택과 이유, 모듈 나누기, 데이터 저장·갱신 방식, 실행 환경 |
| [상세 설계](docs/4_상세설계.md) | Yahoo 주소, 캐시 파일 형식, 계산 엔진 함수, API, 화면, 테스트 |
| [개발 계획](docs/5_개발계획.md) | 시작 전에 정할 것, 0단계(개발 준비)·v1 단계 1~8·v2 단계 9~14의 할 일과 완료 기준, 위험 |
| [확장 아이디어](docs/6_확장아이디어.md) | 아이디어를 고를 때의 고민 (이평선 적립·AI 해설은 v2로 옮김), MCP 서버, 쓸 만한 오픈소스 |
| [개발 워크플로우](docs/7_개발워크플로우.md) | 이슈 → 브랜치 → 테스트 → PR → Claude 리뷰 → 머지, 에이전트와 슬래시 명령, 현황판 기록, 처음 한 번 할 설정 |
| [코드 컨벤션](docs/8_코드컨벤션.md) | 모듈 경계, Python·테스트·API·웹 규칙, 의존성, 문서 |

Claude Code로 작업할 때 지키는 규칙은 [CLAUDE.md](CLAUDE.md)에 있다.

## 개발 환경

```powershell
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements-dev.txt
.\.venv\Scripts\python scripts\check.py
```

`scripts/check.py`는 린트(ruff), 포맷, 타입(mypy), 테스트(pytest), 웹(JS 문법과 `node --test`, Node.js 22.7 이상)을 차례로 돌린다. GitHub Actions도 PR마다 같은 스크립트를 돌린다.

## 개발을 시작할 때

1. [개발 워크플로우](docs/7_개발워크플로우.md)를 읽는다. 모든 변경은 이슈에서 시작해 PR로 들어간다.
2. 문서를 1 → 5 순서로 읽는다. 결과가 맞는지는 계산 규칙이 기준이다.
3. 1~7단계는 끝났다. 다음은 8단계(배포), 그다음 v2(9~14단계)다. 진행은 개발 현황판에서 본다.

## 테스트용 데이터

- `tests/fixtures/yahoo/`: Yahoo Finance 응답을 그대로 저장한 것 (QQQ, QLD, TQQQ, SOXL, USDKRW=X, 005930.KS, 2021-01-01 ~ 2026-11-24).
- `tests/fixtures/expected.json`: 위 데이터로 계산한 기준값. 계산 엔진은 이 값과 같아야 한다.
- `tests/reference_calc.py`: 기준값을 만든 참고 스크립트. `python tests/reference_calc.py --write`로 다시 만든다.
- `tests/test_reference_calc.py`: 참고 스크립트의 출력이 `expected.json`과 같은지 확인한다.
