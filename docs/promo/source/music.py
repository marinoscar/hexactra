# Original synthesized music bed for the hexactra promo. Usage: music.py out.wav total drop outro
import sys, wave
import numpy as np
out, TOTAL, DROP, OUTRO = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), float(sys.argv[4])
SR = 44100; BAR = 2.3; BEAT = BAR / 4; rng = np.random.default_rng(7)
N = int(TOTAL * SR); L = np.zeros(N); R = np.zeros(N); duck = np.ones(N)
hz = lambda m: 440 * 2 ** ((m - 69) / 12)
def add(buf, t0, sig, g=1.0):
    i = int(t0 * SR)
    if i >= N or i < 0: return
    n = min(len(sig), N - i); buf[i:i + n] += sig[:n] * g
def env(n, a, d):  # attack seconds, exponential decay constant seconds
    t = np.arange(n) / SR; return np.minimum(t / a, 1) * np.exp(-t / d)
def lp(x, k):  # one-pole lowpass via cumulative trick (k in 0..1), vectorised with FFT
    X = np.fft.rfft(x); f = np.fft.rfftfreq(len(x), 1 / SR); return np.fft.irfft(X / (1 + (f / k) ** 2), len(x))
# chords: Am F C G (root midi, triad), uplifting loop
CH = [(45, [57, 60, 64, 69]), (41, [57, 60, 65, 69]), (48, [55, 60, 64, 67]), (43, [55, 59, 62, 67])]
def pad(notes, dur, bright):
    n = int(dur * SR); t = np.arange(n) / SR; s = np.zeros(n)
    for m in notes:
        for det in (-0.07, 0.06):
            f = hz(m + det)
            s += sum(np.sin(2 * np.pi * f * h * t + rng.random() * 6) / h ** (2.2 - bright) for h in range(1, 7))
    e = np.minimum(t / 0.5, 1) * np.minimum((dur - t) / 0.4, 1).clip(0, 1)
    return s * e / len(notes)
def pluck(m, dur=0.5):
    n = int(dur * SR); t = np.arange(n) / SR; f = hz(m)
    return (np.sin(2 * np.pi * f * t) + 0.4 * np.sin(4 * np.pi * f * t) + 0.15 * np.sin(6 * np.pi * f * t)) * env(n, 0.004, 0.16)
def kick():
    n = int(0.35 * SR); t = np.arange(n) / SR; f = 45 + 110 * np.exp(-t / 0.035)
    return np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / 0.13)
def hat(d=0.03):
    n = int(0.12 * SR); x = rng.standard_normal(n); x = x - lp(x, 6000); return x * env(n, 0.001, d)
def clap():
    n = int(0.25 * SR); x = rng.standard_normal(n); x = lp(x, 3500) - lp(x, 700); return x * env(n, 0.002, 0.07)
# intro: dark drone + riser into the drop
n = int(DROP * SR); t = np.arange(n) / SR
drone = (np.sin(2 * np.pi * 55 * t) + 0.5 * np.sin(2 * np.pi * 82.4 * t + 1) + 0.3 * np.sin(2 * np.pi * 110.3 * t)) * np.minimum(t / 1.0, 1) * 0.22
riser = lp(rng.standard_normal(n), 2500) * (t / DROP) ** 3 * 0.25
add(L, 0, drone + riser); add(R, 0, drone + np.roll(riser, 300))
for b in range(int(DROP / BEAT)):  # heartbeat ticks in the intro
    add(L, b * BEAT, kick(), 0.35); add(R, b * BEAT, kick(), 0.35)
# impact at the drop
n = int(2.5 * SR); t = np.arange(n) / SR
boom = np.sin(2 * np.pi * np.cumsum(38 + 60 * np.exp(-t / 0.08)) / SR) * np.exp(-t / 0.6) * 0.8
crash = (rng.standard_normal(n) - lp(rng.standard_normal(n), 3000)) * np.exp(-t / 0.7) * 0.12
add(L, DROP, boom + crash); add(R, DROP, boom + np.roll(crash, 500))
# groove from DROP to OUTRO
dry_arp_L = np.zeros(N); dry_arp_R = np.zeros(N)
bar = 0; tt = DROP
while tt < OUTRO - 0.01:
    root, notes = CH[bar % 4]; dur = min(BAR, OUTRO - tt); prog = (tt - DROP) / max(OUTRO - DROP, 1)
    full = bar >= 2          # drums and arp enter after two bars
    p = pad(notes, dur + 0.3, 0.3 + 0.5 * prog) * 0.10
    add(L, tt, p); add(R, tt, np.roll(p, 220))
    for s in range(16):
        ts = tt + s * BEAT / 4
        if ts >= OUTRO: break
        if s % 2 == 0:  # eighth-note bass pulse
            nb = int(BEAT / 2 * SR); tb = np.arange(nb) / SR; f = hz(root - 12 if root > 44 else root)
            bs = (np.sin(2 * np.pi * f * tb) + 0.3 * np.sin(4 * np.pi * f * tb)) * env(nb, 0.005, 0.2) * 0.30
            add(L, ts, bs); add(R, ts, bs)
        if full:
            if s % 4 == 0:
                k = kick(); add(L, ts, k, 0.75); add(R, ts, k, 0.75)
                i = int(ts * SR); m = min(int(0.22 * SR), N - i); duck[i:i + m] = np.minimum(duck[i:i + m], 0.45 + 0.55 * np.arange(m) / int(0.22 * SR))
            if s % 4 == 2: h = hat(); add(L, ts, h, 0.10); add(R, ts, h, 0.07)
            if s % 2 == 1 and bar >= 6: h = hat(0.015); add(L, ts, h, 0.04); add(R, ts, h, 0.06)
            if s in (4, 12) and bar >= 4: c = clap(); add(L, ts, c, 0.16); add(R, ts, c, 0.16)
            seq = [0, 1, 2, 3, 2, 1, 2, 3, 0, 1, 2, 3, 3, 2, 1, 2]
            m_ = notes[seq[s]] + (12 if (bar % 8 >= 4 and s % 4 == 3) else 0) + 12
            pl = pluck(m_) * 0.13
            add(dry_arp_L if s % 2 == 0 else dry_arp_R, ts, pl); add(dry_arp_R if s % 2 == 0 else dry_arp_L, ts, pl, 0.45)
    tt += BAR; bar += 1
# arp with dotted-eighth echo
dly = int(BEAT * 0.75 * SR)
for buf, src in ((L, dry_arp_L), (R, dry_arp_R)):
    e = src.copy()
    for k in range(1, 4): e[dly * k:] += src[:-dly * k] * 0.42 ** k
    buf += e
# outro: sustained A minor add9 with a soft impact, fading to the end
n = int((TOTAL - OUTRO) * SR)
if n > 0:
    t = np.arange(n) / SR
    ch = sum(np.sin(2 * np.pi * hz(m) * t + i) for i, m in enumerate([45, 57, 64, 69, 71, 76])) / 6
    ch = ch * np.exp(-t / 1.6) * 0.5
    bm = np.sin(2 * np.pi * np.cumsum(40 + 50 * np.exp(-t / 0.08)) / SR) * np.exp(-t / 0.5) * 0.6
    add(L, OUTRO, ch + bm); add(R, OUTRO, np.roll(ch, 180) + bm)
L *= 0.55 + 0.45 * duck; R *= 0.55 + 0.45 * duck
# light reverb: convolve with decaying noise
ir_n = int(1.6 * SR); ti = np.arange(ir_n) / SR
def rev(x, seed):
    ir = np.random.default_rng(seed).standard_normal(ir_n) * np.exp(-ti / 0.45); ir = lp(ir, 5000)
    m = len(x) + ir_n; y = np.fft.irfft(np.fft.rfft(x, m) * np.fft.rfft(ir, m), m)[:len(x)]
    return y / (np.abs(y).max() + 1e-9) * np.abs(x).max()
L = L + 0.22 * rev(L, 1); R = R + 0.22 * rev(R, 2)
# fades and master
t = np.arange(N) / SR; fade = np.minimum(t / 0.3, 1) * np.minimum((TOTAL - t) / 1.2, 1).clip(0, 1)
st = np.stack([L, R], 1) * fade[:, None]; print('pre-peak',np.abs(st).max(),'rms',np.sqrt((st**2).mean())); st = st / np.abs(st).max(); st = np.tanh(st * 1.3) / np.tanh(1.3) * 0.89
w = wave.open(out, 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes((st * 32767).astype('<i2').tobytes()); w.close()
