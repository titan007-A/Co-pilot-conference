import soundcard as sc
import numpy as np
import queue 
import threading
import sys
import os
import time
from faster_whisper import WhisperModel

from pieces import BLOCK, Pieces

# NVIDIA DLL PATH SETUP

cublas_path = os.path.join(sys.prefix, "Lib", "site-packages", "nvidia", "cublas", "bin")
cudnn_path = os.path.join(sys.prefix, "Lib", "site-packages", "nvidia", "cudnn", "bin")

if os.path.exists(cublas_path):
    os.add_dll_directory(cublas_path)
if os.path.exists(cudnn_path):
    os.add_dll_directory(cudnn_path)

os.environ["PATH"] = cublas_path + os.pathsep + cudnn_path + os.pathsep + os.environ.get("PATH", "")
os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "0"  


#  AUDIO ENGINE CLASS

class Audio_engine():
    def __init__(self):
        # Audio configuration
        self.native_samplerate = 48000     
        self.whisper_sample_rate = 16000   
        self.language = None  # Whisper finds out by itself; "en" or "hi" fixes it
        self.audio_queue = queue.Queue()
        self.pieces = Pieces(self.audio_queue.put)
        self.send_now = threading.Event()
        self.is_running = False  

        # A hint for spelling. Whisper follows a sentence better than a list.
        self.prompt_profiles = {
            "Techie Mode": "A call about an API, latency, Postgres, Redis, SQL, Docker, Python, PyTorch, YOLO and machine learning.",
            "Student Mode": "A talk about B.Tech, Computer Science, the semester, an assignment, an internship, the viva and the project report.",
            "Corporate Mode": "A meeting about KPIs, Q3, ROI, the sprint, deliverables, action items, the roadmap and stakeholders."
        }
        self.current_profile_name = "Techie Mode"
        self.current_prompt = self.prompt_profiles[self.current_profile_name]
        
        #  Soundcard Loopback
        self.speaker = sc.default_speaker()
        self.loopback_mic = sc.get_microphone(self.speaker.id, include_loopback=True)
        print(f"[Setup] Intercepting audio from: {self.speaker.name}")

    def set_profile(self, profile_name):
        """Updates the active prompt context mid-stream from the GUI selection."""
        if profile_name in self.prompt_profiles:
            self.current_profile_name = profile_name
            self.current_prompt = self.prompt_profiles[profile_name]
            print(f"[Engine] Prompt context shifted to: {profile_name}")

    def transcribe(self, text_callback=print):
        """The Brain: Runs in the background, converting queued audio to text."""
        print("[Setup] Loading Whisper Model...")
        try:
            model = WhisperModel("large-v3-turbo", device="cuda", compute_type="float16")
        except Exception as e:
            # No NVIDIA card (or no cuDNN): slower, but it still works.
            print(f"[Setup] GPU not usable ({e}). Falling back to CPU.")
            model = WhisperModel("small", device="cpu", compute_type="int8")
        print("[Setup] Model Loaded! Ready to transcribe.")

        while True:
            whisper_ready_audio = self.audio_queue.get()
            try:
                # Read current prompt configuration state
                active_prompt = self.current_prompt

                segments, _ = model.transcribe(
                    whisper_ready_audio,
                    beam_size=4,
                    language=self.language,
                    vad_filter=True,
                    condition_on_previous_text=False,
                    initial_prompt=active_prompt  
                )

                heard = " ".join(s.text.strip() for s in segments if not self._invented(s)).strip()
                if heard:
                    text_callback(heard)

            except Exception as e:
                print(f"Transcription error: {e}")   
            finally:
                self.audio_queue.task_done()

    @staticmethod
    def _invented(segment):
        """Loops, and words Whisper writes when there are none."""
        return segment.compression_ratio > 2.4 or (segment.no_speech_prob > 0.6 and segment.avg_logprob < -0.7)

    def catch_up(self, timeout=8.0):
        """Returns when everything said up to now is written down."""
        until = time.time() + timeout
        self.send_now.set()
        while self.is_running and time.time() < until:
            if not self.send_now.is_set() and not self.audio_queue.unfinished_tasks:
                return
            time.sleep(0.05)

    def start_listening(self):
        """The Ear: Runs on the main thread, capturing desktop audio."""
        frames_per_block = int(self.native_samplerate * BLOCK)
        downsample_ratio = self.native_samplerate // self.whisper_sample_rate
        self.is_running = True  
        
        try:
            with self.loopback_mic.recorder(samplerate=self.native_samplerate) as mic:
                while self.is_running:  
                    block = mic.record(numframes=frames_per_block)

                    # Mono, then 48 to 16 kHz. Averaging keeps high tones from folding back into the speech.
                    mono = np.mean(block, axis=1, dtype=np.float32)
                    whole = len(mono) // downsample_ratio * downsample_ratio
                    self.pieces.push(mono[:whole].reshape(-1, downsample_ratio).mean(axis=1))

                    if self.send_now.is_set():
                        self.pieces.send()
                        self.send_now.clear()

        except KeyboardInterrupt:
            print("\n[Exit] Quitted successfully.")
        except Exception as e:
            print(f"\n[Error] Could not capture audio: {e}")

# EXECUTION BLOCK

if __name__ == "__main__":
    print("Initiating transcribing pipeline via CLI fallback...\n")
    
    engine = Audio_engine()

    transcriber_thread = threading.Thread(target=engine.transcribe, args=(print,), daemon=True)
    transcriber_thread.start()        

    engine.start_listening()