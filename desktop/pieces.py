"""Cuts the sound at pauses and leaves the silence out. Same rules as web/pieces.js."""
import numpy as np

BLOCK = 0.1  # seconds in one push


class Pieces:
    # Whisper runs on this machine, so pieces can be shorter than in the web version.
    def __init__(self, on_piece, shortest=4.0, longest=24.0, pause=0.6, quiet=1.5):
        self.on_piece = on_piece
        self.shortest, self.longest, self.pause, self.quiet = shortest, longest, pause, quiet
        self.floor = 0.002
        self.lead = []
        self._reset([])

    def _reset(self, blocks):
        self.blocks = blocks  # (samples, rms, is speech)
        self.silence = 0.0

    def push(self, samples):
        rms = float(np.sqrt(np.mean(samples ** 2))) if len(samples) else 0.0
        # The room's own noise: drops at once, climbs slowly.
        self.floor = max(rms, 0.0005) if rms < self.floor else min(self.floor * 1.01, 0.01)
        speech = rms > max(0.004, self.floor * 3)
        block = (samples, rms, speech)

        if speech:
            if self.silence > self.pause or not self.blocks:
                self.blocks += self.lead
            self.lead = []
            self.silence = 0.0
            self.blocks.append(block)
        else:
            self.silence += BLOCK
            if self.blocks and self.silence <= self.pause:
                self.blocks.append(block)
            else:
                self.lead = self.lead[-2:] + [block]

        seconds = len(self.blocks) * BLOCK
        if self.silence > self.pause and (seconds >= self.shortest or self.silence >= self.quiet):
            self.send()
        elif seconds >= self.longest:
            self._split()

    def _split(self):
        """Nobody paused for breath: cut at the quietest moment of the last few seconds."""
        start = len(self.blocks) - round(5 / BLOCK)
        at = min(range(start, len(self.blocks)), key=lambda i: self.blocks[i][1])
        rest = self.blocks[at:]
        self.blocks = self.blocks[:at]
        self.send()
        self._reset(rest)

    def send(self):
        blocks = self.blocks
        self._reset([])
        if sum(b[2] for b in blocks) * BLOCK >= 0.3:
            self.on_piece(np.concatenate([b[0] for b in blocks]))
