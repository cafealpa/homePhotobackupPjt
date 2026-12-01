# 홈 포토 백업 (Home Photo Backup)

안드로이드 사진·동영상을 집에 있는 PC로 백업하고, 웹 브라우저에서 타임라인·앨범·인물별로
찾아볼 수 있는 개인용 사진 서버입니다. 클라우드에 사진을 올리지 않고 내 PC에 보관합니다.

- **백업** — 폰의 사진/동영상을 자동으로 업로드. 해시 기반 중복 검사로 같은 사진은 다시 올리지 않습니다.
- **정리** — 촬영일시(EXIF) 기준으로 월별 폴더에 저장. 원본은 저장 후 절대 수정하지 않습니다.
- **보기** — 웹 뷰어에서 타임라인(일/주/월), 즐겨찾기, 앨범, 지도, 기기별, 휴지통.
- **여행** — 웹 뷰어의 여행 메뉴에서 촬영 기간을 검색해 사진을 선택하고, 날짜별로 사진·촬영 위치·메모와 항공편·숙소를 볼 수 있습니다. 검색은 파일명 또는 EXIF에서 촬영 날짜를 확인한 사진을 대상으로 합니다. 같은 기간에 추가 백업한 사진은 여행 상세의 **사진 추가 · 제외**에서 선택해 저장할 수 있습니다. 사진 제외와 여행 삭제는 원본을 보존합니다.
  - **여행 지도**에서 전체 기간이나 하루의 촬영 지점을 고르면 그 좌표에서 찍은 사진을 모아 볼 수 있습니다.
    촬영 지점에는 반경 25km 안에서 가장 가까운 지명과 거리가 표시됩니다. 전 세계 도시와 한국·일본의 동네, 역, 박물관, 공원 지명을 로컬에서 조회합니다. [GeoNames 자료 및 라이선스](https://www.geonames.org/export/)
  - **감성 앨범**은 대표 사진을 표지로 사용합니다. 사진이나 메모가 있는 날을 순서대로 넘기고, 사진을 눌러 크게 볼 수 있습니다.
- **인물** — 얼굴 인식으로 사람별 묶어보기 (선택 기능, 별도 설치 필요).
- **대용량 임포트** — PC에 이미 쌓여 있는 사진 폴더를 통째로 가져오기. 진행률·중지·이어하기를
  지원하고, 같은 드라이브라면 복사 대신 이동(rename)이라 추가 공간 없이 끝납니다.

## 구성

| 폴더 | 내용 |
|---|---|
| `server/` | Kotlin + Spring Boot API 서버 및 웹 뷰어. SQLite에 메타데이터 저장 |
| `prepare-search-model.ps1` | JVM 사진 검색용 SigLIP 2 모델 준비 |
| `docs/` | 설계 문서 |

안드로이드 앱은 **별도 저장소**에 있습니다 — [cafealpa/homephoto-android](https://github.com/cafealpa/homephoto-android).
(2026-08-19에 이 저장소에서 분리했습니다. 히스토리는 그쪽에 보존돼 있습니다.)

## 빠른 시작 (사용자)

빌드 없이 바로 쓰려면 **Releases**에서 `homephoto-server-x.y.z.zip`을 받으세요.

1. 압축을 풀고 `start-server.bat` 더블클릭 (Java 21 이상 필요 — https://adoptium.net)
2. 브라우저에서 `http://localhost:8080` 접속, 최초 API 키는 `dev-key-change-me`
3. **설정에서 API 키와 저장소 경로를 바꾸고 서버를 재시작하세요**
4. 폰에 앱을 설치하고 서버 주소(`http://내부IP:8080`)와 API 키를 입력
5. PC에 이미 있는 사진은 설정 맨 아래 **대용량 로컬 임포트**로 가져옵니다

자세한 안내는 zip 안의 `README.txt`에 있습니다.

기존 운영 서버의 JAR만 갱신하려면 루트의 `build-jar.ps1`과
`update-server-jar.ps1`을 사용하세요. [JAR 직접 배포 안내](deploy/README.md)

## 개발

### 서버

```bash
cd server && ./gradlew bootRun
```

IntelliJ에서 실행해도 됩니다. 설정은 `server/src/main/resources/application.yml`이 기본값이고,
`server/config/application.yml`이 있으면 그 값이 우선합니다(웹 설정 페이지가 저장하는 파일).
이 파일에는 API 키가 평문으로 들어있어 git에 올라가지 않습니다.

주요 설정값:

| 키 | 기본값 | 설명 |
|---|---|---|
| `homephoto.storage-root` | `./data` | 사진·썸네일·DB가 쌓이는 위치 |
| `homephoto.api-key` | `dev-key-change-me` | 클라이언트가 `X-Api-Key`로 보내야 하는 값 |
| `homephoto.maps.browser-key-file` | `config/google-maps-browser.key` | 웹 지도에 사용할 Google Maps JavaScript API 키 파일. 서버 실행 폴더 기준 |
| `homephoto.ffmpeg-path` | `./tools/ffmpeg.exe` | 동영상 썸네일·HEIC 변환용 |

웹 지도는 로그인한 사용자가 지도를 열 때 Google Maps를 불러옵니다. 개발 환경에서는
`server/config/google-maps-browser.key`에 브라우저용 키를 한 줄로 저장하세요.
배포할 때는 서버 실행 폴더의 `config/`에 같은 파일을 둡니다. 키 파일은 Git과 JAR에서 제외됩니다.

`ffmpeg.exe`는 용량(212MB) 때문에 저장소에 포함하지 않습니다. 새 환경에서는
직접 받아 `server/tools/`에 넣으세요. 없으면 동영상 썸네일만 생성되지 않고 나머지는 정상 동작합니다.

### 안드로이드

별도 저장소 [cafealpa/homephoto-android](https://github.com/cafealpa/homephoto-android)를 클론해 Android Studio에서 엽니다.
빌드 방법·소스 구조·디자인 규칙은 그쪽 README, 화면과 디자인 토큰 기준은 그쪽 `docs/UI.md`에
있습니다. 서버 API(`X-Api-Key` 인증, 타임라인·썸네일·인물)는 이 저장소가 기준입니다.

### 얼굴 인식과 벡터 검색 (선택)

얼굴 검출·특징 추출과 사진·얼굴 벡터 검색은 모두 JVM 서버 내부에서 실행합니다.
별도 Python 워커나 검색 서비스는 필요하지 않습니다.

얼굴 검출과 특징 추출은 기존 로컬 1600px 썸네일을 사용합니다.
생성 대기·실패 처리와 기존 결과 호환성, 품질 비교 범위는 [얼굴 입력 안내](docs/FACE-THUMBNAIL-INPUT.md)를 확인하세요.

- 얼굴 인식: [JVM 얼굴 인식 안내](docs/JVM-FACE-RECOGNITION.md)
- 사진·유사 얼굴 검색: [모델 준비와 JVM 검색 전환](docs/JVM-VECTOR-SEARCH.md)
- 사진 검색 모델: `prepare-search-model.ps1`로 별도 준비하며 JAR에는 포함하지 않습니다.

## 배포본 만들기

```bash
cd server && ./package-release.bat
```

배포 ZIP에는 JVM 검색 모델 준비 스크립트를 함께 담습니다. 모델 파일은 설치 위치에 별도로 준비하세요.

`gradlew bootJar`로 실행 가능한 jar를 만들고, 실행 스크립트·안내문과 함께
`server/release/homephoto-server-x.y.z.zip`으로 묶습니다. 이 zip을 GitHub Releases에 올리면 됩니다.

`package-release.bat withffmpeg`로 실행하면 `tools/ffmpeg.exe`도 함께 담습니다(용량 +212MB).

버전은 `server/build.gradle.kts`의 `version` 값을 따라갑니다. 릴리즈할 때마다 올려주세요.

### 서버 실행/중지 스크립트

`server/` 폴더와 배포 zip 양쪽에서 동일하게 동작합니다.

| 스크립트 | 동작 |
|---|---|
| `start-server.bat` | Java 확인 → 8080 중복 실행 확인 → jar 실행(새 창). 얼굴 인식과 검색은 JVM 내부에서 실행. 개발 환경에서 jar가 없으면 자동 빌드 |
| `stop-server.bat` | 8080 포트를 쓰는 서버 프로세스를 종료 |

### 업데이트

Windows x64 배포의 서버 JAR와 해시 이름의 얼굴 인식 런타임 JAR를 같은 폴더에 복사하고 재시작하면 됩니다. `data`, `config`, 모델 폴더는 그대로 두세요. 자세한 절차는 [JAR 직접 배포 안내](deploy/README.md)를 참고하세요.
DB 스키마 변경은 서버가 시작할 때 자동으로 반영합니다.

## 문서

- [docs/DESIGN.md](docs/DESIGN.md) — 아키텍처, 저장 구조, API, 개발 이력
- [docs/KIDSNOTE.md](docs/KIDSNOTE.md) — 키즈노트 사진 가져오기
- [docs/STORAGE-PUBLICATION-REGRESSION.md](docs/STORAGE-PUBLICATION-REGRESSION.md) — 원본 저장소 분리·Google Photos 게시 전 기존 동작과 회귀 검증 기준
- [docs/STORAGE-ADAPTER.md](docs/STORAGE-ADAPTER.md) — 2단계 원본 StorageAdapter 계약·로컬 구현·검증 결과
- [docs/STORAGE-ACCESS.md](docs/STORAGE-ACCESS.md) — 3단계 원본 접근·설정 분리와 HTTP/Range 검증 결과
- [docs/GOOGLE-PHOTOS-METADATA-POC.md](docs/GOOGLE-PHOTOS-METADATA-POC.md) — 5단계 소량 EXIF 검증 이미지 생성·일회성 OAuth 업로드와 실제 계정 확인 절차
- [docs/GOOGLE-PHOTOS-PUBLICATION.md](docs/GOOGLE-PHOTOS-PUBLICATION.md) — 6~9단계 파생 JPEG·인증·영속 게시 큐·관리 화면과 소량 활성화 절차
