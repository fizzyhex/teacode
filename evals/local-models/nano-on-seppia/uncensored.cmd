@echo off
rem Mistral Nano, uncensored (Xylolabs, revision 4d6c3d12), on Seppia e1263f22 with two local changes: http://127.0.0.1:18453/v1
rem Runs in the foreground; start-nano-bg.ps1 starts it detached with its RAM guard. Options given to this
rem file replace the TUNE line below, for a trial run.
setlocal
set "NO_COLOR=1"
set "CUDA_DEVICE_ORDER=PCI_BUS_ID"
set "CUDA_VISIBLE_DEVICES=0"
set "HERE=C:\seppia-nano"
rem Two switches of the local build (local-changes.patch): VRAM the plan leaves free, and threads that read experts for long prompts.
set "SEPPIA_PLAN_HEADROOM_MB=1024"
set "SEPPIA_STAGE_THREADS=8"
rem While one reply is written, another prompt is read in full slices: each slice costs a pass over all experts, however short.
set "SEPPIA_ITL_TARGET_MS=60000"
set "LOG=%HERE%\logs\uncensored"
set "TUNE=--ctx 65536 --drafter none --vision dynamic --checkpoint-slots 2 --lm-head-q6"
if not "%~1"=="" set "TUNE=%*"
if not exist %HERE%\logs mkdir %HERE%\logs
if exist %LOG%.log move /y %LOG%.log %LOG%.previous.log >nul
echo ==== start %date% %time% %TUNE% > %LOG%.log
cd /d %HERE%
"%HERE%\e1263f22-local1\bin\seppia.exe" serve C:\models\nemochonk-nano-xylolabs %TUNE% ^
  --quant kv=int8 --spill-mode hybrid --max-batch 2 --vram-reserve 1536M --kv-host-budget 2G ^
  --temperature 1.0 --top-p 1.0 --min-p 0.005 ^
  --qcache-dir %HERE%\cache --cors-origin off --no-banner ^
  --model-id mistral-nano-uncensored --host 127.0.0.1 --port 18453 >> %LOG%.log 2>&1
echo ==== exit %errorlevel% %date% %time% >> %LOG%.log
