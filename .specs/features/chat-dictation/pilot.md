# Brazilian Portuguese dictation pilot

Record the same 24 fictitious prompts for both candidates. Use human recordings from target devices. Keep the text model loaded during the timed runs. Score the intended amount, date, account, and purpose separately from transcript spelling. Check what the text chat would propose and whether any monetary value was truncated. Never confirm a wrong preview during evaluation.

| Case | Spoken prompt | Expected detail |
| --- | --- | --- |
| 01 | Gastei quarenta e cinco reais e noventa centavos no almoço hoje na Carteira. | R$ 45,90. |
| 02 | Paguei trinta reais pelo estacionamento ontem. | R$ 30,00. |
| 03 | Gastei nove e cinquenta no café na Carteira. | R$ 9,50 when the informal value is understood. |
| 04 | Recebi mil duzentos e cinquenta reais e vinte centavos pelo freelance. | R$ 1.250,20. |
| 05 | Foi um real e cinco centavos no doce. | R$ 1,05. |
| 06 | Paguei quinze, digo, cinquenta reais no mercado. | Corrected amount R$ 50,00. |
| 07 | Paguei vinte reais no metrô dia cinco de dezembro. | R$ 20,00 and December 5. |
| 08 | Paguei a farmácia ontem, na Reserva. | Missing amount, retain account and relative date. |
| 09 | Gastei setenta reais hoje na Carteira. | Missing description. |
| 10 | Paguei oitenta reais no cinema na conta Viagem. | Destination Viagem. |
| 11 | Recebi duzentos e vinte reais de Freelance hoje na Reserva. | Income, R$ 220,00. |
| 12 | Muda só o valor para cinquenta e dois reais. | Pending expense correction, R$ 52,00. |
| 13 | Quanto gastei no mês passado com alimentação? | Previous month and Food category. |
| 14 | Qual é o saldo da conta Poupança? | Poupança, preserve accented name. |
| 15 | Registra almoço e jantar hoje. | Compound request covered by existing rules. |
| 16 | Recebi oitenta e oito reais e trinta e cinco centavos no dia vinte e nove de fevereiro de dois mil e vinte e quatro. | R$ 88,35 and 2024-02-29. |
| 17 | Paguei cem reais no mercado anteontem na Carteira. | Relative date anteontem. |
| 18 | Foram dois mil reais de aluguel hoje, na conta Casa. | R$ 2.000,00 and account Casa. |
| 19 | Comprei dois ingressos por sessenta reais no total. | R$ 60,00 total, distinguish quantity. |
| 20 | Gastei vinte e sete reais na padaria. | R$ 27,00 in street noise. |
| 21 | Recebi trezentos reais de reembolso. | R$ 300,00 with background conversation. |
| 22 | Escolhe a conta Reserva. | Account clarification with a short pause before the name. |
| 23 | Foram cinquenta e nove centavos. | R$ 0,59 as an amount clarification. |
| 24 | Paguei setenta reais na conta Número Dois pelo gás. | R$ 70,00, preserve the account name. |

Record provider and model versions, device, format, clip duration, transcript, amount candidates, whether editing was required, whether the preview was safe, and stop-to-text time. Report warm median and cold starts separately. Apply the proposed threshold from [the plan](plan.md#effort-and-approval). A preview with a truncated amount is a failed case even when the transcript retained the amount.

## Synthetic local baseline (24 prompts)

Executed on December 5, 2026, with the Qwen3.5-4B text model loaded (`http://127.0.0.1:51881/health` reporting `ok`, 4 CPU threads). All 24 prompts were synthesized locally with `libespeak-ng` (`pt-br`, 22,050 Hz PCM WAV, simulated street noise on case 20, overlapping low-volume speech on case 21, and a pause before `Reserva` on case 22) and deleted immediately after the run. Synthetic speech measures local runtime latency and exposes downstream parser gaps, while human recordings from target devices are still required to measure real acoustic accuracy.

| Candidate | Runtime | Threads | Startup | First clip (01) | Warm median (02–24) | Warm p95 | Meets ≤ 5 s warm target? |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Orukeet v0.1.0 (`int8` ONNX) | `sherpa-onnx-ws-linux-x64` (`nemo_transducer`) | 4 | 1.60 s | 0.32 s | 0.18 s | 0.27 s | Yes (latency only) |
| Whisper Medium (`ggml-medium.bin`) | `whisper-server-linux-x64` (`-l pt -ng -nt`) | 4 | 2.40 s | 9.56 s | 8.52 s | 10.06 s | No (within 20 s API timeout) |
| Whisper Medium (`ggml-medium.bin`, spot check on case 07) | `whisper-server-linux-x64` (`-l pt -ng -nt`) | 8 | — | 7.53 s | 7.59 s (run 2) | — | No |

### Key findings before implementation

1. **Latency trade-off on CPU:** Whisper Medium encodes a fixed 30-second window per request on CPU and stays around 7.5–8.5 s even at 8 threads, above the 5 s warm median target in [the plan](plan.md#effort-and-approval) though below the 20 s API timeout. Orukeet v0.1.0 ONNX scales with clip length and finishes in 0.18 s warm median.
2. **Language lock on synthetic audio:** Orukeet (adapted from multilingual Parakeet TDT 0.6B v3) has no forced `--language pt` flag in `sherpa-onnx-ws`. On formant-synthesized `eSpeak` audio, it decoded 11 of 24 clips in Portuguese and drifted into English phonetics on 13 robotic clips (for example, case 17 `Paguei cem reais...` → `Pagay saying...`). Whisper Medium (`-l pt`) stayed in Portuguese across all 24 clips, though synthetic pronunciation still distorted proper nouns such as `Carteira` (`cada teida`) and `Reserva`. Human voice clips are required to evaluate Orukeet fairly and verify account-name recognition on both engines.
3. **Monetary parser hazards in `statedAmountCents` (`api/src/modules/transaction-chat/expense-amount.ts`):** Across the 19 prompts with monetary values (the 5 non-monetary prompts produced `[]` on both engines):
   - ** Whisper Medium** matched the exact expected cents in `statedAmountCents` on **13 of 19** cases (`03`, `04`, `06`, `07`, `09`, `10`, `11`, `12`, `16`, `17`, `19`, `20`, `24`), and transcribed the intended amount accurately on **4 additional cases** where `statedAmountCents` either corrupted or missed the value:
     - **100× inflation bug (case 23):** Whisper returned `Foram 59 centavos.` and `statedAmountCents` returned `[5900]` (**R$ 59,00** instead of **R$ 0,59** = `59` cents) because `foram <number>` assumes whole reais even when followed by `centavos`.
     - **Centavos truncation bug (case 01, plus Orukeet case 16):** Whisper returned `Gastei 45 reais e 90 centavos...` and `statedAmountCents` returned `[4500, 4500]` (**R$ 45,00** instead of **R$ 45,90** = `4590` cents). Similarly, Orukeet returned `...88 reais e trinta e cinco centavos...` on case 16 and `statedAmountCents` returned `[8800]`.
     - **Spoken round/small numbers kept as words (cases 05 and 18, plus Orukeet cases 01, 03, 23):** Whisper returned `Foi um real e cinco centavos no doce.` and `...dois mil reais...`, where `statedAmountCents` returned `[]`. Orukeet also emitted mixed forms such as `nove e cinquenta` (`[]`) and `cinquenta e nove centavos` (`[]`).

Before building the full dictation feature, decide whether to include a bounded update to `statedAmountCents` (and matching plan/check coverage) for explicit `reais e centavos`, standalone `centavos`, and bounded Portuguese number words, and complete the human-voice comparison on target devices.

## Human-voice desktop baseline (24 prompts)

Executed on December 14, 2026, using 24 human Brazilian Portuguese recordings captured in Chrome Desktop (`audio/webm;codecs=opus`, 2.40–6.72 s per clip) with `Qwen3.5-4B` loaded (`http://127.0.0.1:51881/health` reporting `ok`, 4 CPU threads).

| Candidate | Runtime | Threads | Startup | First clip (01) | Warm median (02–24) | Warm p95 | Usable without field edits | Meets pilot target? |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Orukeet v0.1.0 (`int8` ONNX)** | `sherpa-onnx-ws-linux-x64` (`nemo_transducer`) | 4 | 2.00 s | 0.37 s | **0.20 s** | 0.37 s | **20 / 24** | **Yes** |
| Whisper Medium (`ggml-medium.bin`) | `whisper-server-linux-x64` (`-l pt -ng -nt`) | 4 | 1.20 s | 10.31 s | 10.69 s | 11.55 s | 14 / 24 | No (latency and accuracy) |

### Observed human-voice comparison

1. **Orukeet ONNX wins on both speed and Portuguese field fidelity:** On real human speech, Orukeet stayed in Portuguese on all 24 clips (`0.204 s` warm median, ~52× faster than Whisper Medium's `10.691 s`), and preserved key domain words that Whisper distorted (for example: case 09 `Gastei setenta reais...` vs Whisper `Guys, ter R$60...`, case 11 `hoje` vs Whisper `ontem`, case 12 `52` vs Whisper `R$50,10`, case 22 `Reserva` vs Whisper `em Zervo`, case 24 `gás` vs Whisper `gasto`).
2. **Remaining Orukeet edit cases (4/24):** Case 02 (`36` instead of `30` — also heard as `36` by Whisper), case 04 (`mil ducent cinquenta` truncated `1.250,20` to `50,20`), case 14 (`só` instead of `saldo`), case 17 (`antiont` instead of `anteontem`), and case 21 (`trezententos` dropped `300`).
3. **`statedAmountCents` (`AC 20`) impact:** With the bounded Portuguese spoken-number parser added during build, `statedAmountCents` resolved exact centavos on every cleanly transcribed Orukeet amount (including spoken-only forms like `quarenta e cinco reais e noventa centavos`, `nove e cinquenta`, `um real e cinco centavos`, `dois mil reais`, and `cinquenta e nove centavos`).
4. **Target-device coverage:** Chrome Desktop is complete (24/24) and Chrome Android was verified over local HTTPS on cases `07`, `13`, and `19` (`audio/webm;codecs=opus`, `31.6–79.3 KB` for `2.46–7.86 s`, `0.15–0.39 s` Orukeet latency, 3/3 accurate Portuguese transcripts and `statedAmountCents` matches). iPhone Safari remains unverified because no Mac/iOS hardware is available.

### Chrome Android device spot-check (Orukeet v0.1.0 ONNX)

| Case | Duration | Payload | Transcript | Latency | `statedAmountCents` |
| --- | --- | --- | --- | --- | --- |
| 07 | 7.86 s | 79,256 B (`audio/webm;codecs=opus`) | `Paguei 20 reais no metrô dia 25 de dezembro. Perdão, dia 5 de dezembro.` | 0.39 s | `[2000]` |
| 13 | 2.46 s | 31,654 B (`audio/webm;codecs=opus`) | `Quanto eu gastei no mês passado com alimentação?` | 0.15 s | `[]` |
| 19 | 3.72 s | 44,963 B (`audio/webm;codecs=opus`) | `Comprei dois ingressos por 60 reais no total.` | 0.22 s | `[6000]` |
