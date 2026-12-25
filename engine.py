import argparse
import json
import os
import re
import statistics
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


THEME_DEFAULTS = {
    "hormozi": {"color": "#FFE14D", "max_words": 3, "max_chars": 18, "uppercase": True},
    "box":     {"color": "#FFE14D", "max_words": 1, "max_chars": 16, "uppercase": True},
    "tiktok":  {"color": "#00F0FF", "max_words": 2, "max_chars": 18, "uppercase": True},
    "clean":   {"color": "#FFE14D", "max_words": 4, "max_chars": 28, "uppercase": False},
    "classic_white": {"color": "#FFFF00", "max_words": 4, "max_chars": 28, "uppercase": True},
    "neon_glow": {"color": "#00FFFF", "max_words": 3, "max_chars": 20, "uppercase": True},
    "mrbeast_box": {"color": "#FFFF00", "max_words": 1, "max_chars": 16, "uppercase": False},
    "fire_impact": {"color": "#FF4444", "max_words": 2, "max_chars": 18, "uppercase": True},
}

# Extra subtitle looks use only the two font files shipped with this project.
# size is a fraction of the shorter output edge; anchor is (x, y, ASS alignment).
TEMPLATES = {
    "tpl_satu_kata": {"font": "Anton", "size": 0.112, "anchor": (0.50, 0.68, 5), "color": "#FFFFFF", "max_words": 1, "upper": True, "kind": "side"},
    "tpl_serif_tumpuk": {"font": "Bebas Neue", "size": 0.084, "anchor": (0.50, 0.72, 2), "color": "#FFFFFF", "max_words": 2, "upper": True, "kind": "stack"},
    "tpl_dua_baris": {"font": "Bebas Neue", "size": 0.060, "anchor": (0.50, 0.80, 2), "color": "#E9E4DA", "max_words": 4, "upper": False, "kind": "soft"},
    "tpl_grunge_besar": {"font": "Anton", "size": 0.120, "anchor": (0.50, 0.69, 5), "color": "#E7E1D5", "max_words": 2, "upper": True, "kind": "grunge"},
    "tpl_glow_merah": {"font": "Anton", "size": 0.096, "anchor": (0.50, 0.72, 2), "color": "#FF3C32", "max_words": 2, "upper": True, "kind": "glow"},
    "tpl_kuning_tumpuk": {"font": "Anton", "size": 0.090, "anchor": (0.50, 0.70, 2), "color": "#F9EC2B", "max_words": 2, "upper": True, "kind": "stack"},
    "tpl_karaoke_abu": {"font": "Bebas Neue", "size": 0.065, "anchor": (0.50, 0.82, 2), "color": "#B8BDC7", "max_words": 3, "upper": False, "kind": "karaoke"},
    "tpl_serif_halus": {"font": "Bebas Neue", "size": 0.060, "anchor": (0.50, 0.78, 2), "color": "#F1EEE7", "max_words": 4, "upper": False, "kind": "soft"},
    "tpl_satu_kata_bawah": {"font": "Anton", "size": 0.105, "anchor": (0.50, 0.84, 2), "color": "#FFFFFF", "max_words": 1, "upper": True, "kind": "punch"},
    "tpl_baris_kiri": {"font": "Bebas Neue", "size": 0.065, "anchor": (0.10, 0.78, 1), "color": "#FFFFFF", "max_words": 4, "upper": False, "kind": "left"},
    "tpl_campur_font": {"font": "Anton", "size": 0.082, "anchor": (0.50, 0.76, 2), "color": "#FFFFFF", "max_words": 3, "upper": False, "kind": "mixed"},
}


def hex_to_ass_color(hex_str, alpha="00"):
    s = (hex_str or "").strip().lstrip("#")
    if len(s) != 6 or not re.fullmatch(r"[0-9a-fA-F]{6}", s):
        s = "FFE14D"
    r, g, b = s[0:2], s[2:4], s[4:6]
    return f"&H{alpha.upper()}{b.upper()}{g.upper()}{r.upper()}&"


def is_bright_hex(hex_str):
    s = (hex_str or "").strip().lstrip("#")
    if len(s) != 6 or not re.fullmatch(r"[0-9a-fA-F]{6}", s):
        return True
    r, g, b = int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)
    return (0.299 * r + 0.587 * g + 0.114 * b) > 155


def format_ass_time(seconds):
    total_cs = max(0, int(round(seconds * 100)))
    cs = total_cs % 100
    total_s = total_cs // 100
    s = total_s % 60
    total_m = total_s // 60
    m = total_m % 60
    h = total_m // 60
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def escape_ass_word(text):
    text = re.sub(r"[\\{}\r\n]+", " ", str(text))
    text = re.sub(r"\s+", " ", text).strip()
    return text


def build_chunks(words, max_words, max_chars=20, max_gap=0.55):
    chunks = []
    cur = []
    cur_len = 0
    for w in words:
        wlen = len(w["text"])
        need_split = False
        if cur:
            gap = w["start"] - cur[-1]["end"]
            prev_text = cur[-1]["text"]
            if len(cur) >= max_words:
                need_split = True
            elif gap > max_gap:
                need_split = True
            elif prev_text.endswith((".", "!", "?")):
                need_split = True
            elif cur_len + 1 + wlen > max_chars:
                need_split = True
        if need_split:
            chunks.append(cur)
            cur = [w]
            cur_len = wlen
        else:
            cur.append(w)
            cur_len += (1 + wlen) if len(cur) > 1 else wlen
    if cur:
        chunks.append(cur)
    return chunks


def build_ass_content(
    words,
    width=720,
    height=1280,
    theme="hormozi",
    color_hex="",
    position="bottom",
    font_name="Arial Black",
    font_scale=1.0,
    uppercase_opt=None,
    max_words_override=0,
):
    if theme in TEMPLATES:
        return build_template_ass(words, width, height, theme, color_hex, position,
                                  font_scale, uppercase_opt, max_words_override)
    theme = theme if theme in THEME_DEFAULTS else "hormozi"
    cfg = THEME_DEFAULTS[theme]
    accent_hex = color_hex if color_hex else cfg["color"]
    accent_ass = hex_to_ass_color(accent_hex, "00")
    white_ass = "&H00FFFFFF&"
    soft_white_ass = "&H00DCDCDC&"
    black_ass = "&H00000000&"
    shadow_ass = "&H80000000&"

    use_upper = cfg["uppercase"] if uppercase_opt is None else bool(uppercase_opt)
    box_theme = theme in ("box", "mrbeast_box")
    max_words = max_words_override if (max_words_override > 0 and not box_theme) else cfg["max_words"]
    max_chars = max(cfg["max_chars"], max_words * 8)

    short_side = max(320, min(width, height))
    base_factor = {
        "hormozi": 0.088,
        "box": 0.095,
        "tiktok": 0.086,
        "clean": 0.062,
        "classic_white": 0.062,
        "neon_glow": 0.088,
        "mrbeast_box": 0.095,
        "fire_impact": 0.090,
    }[theme]
    font_size = max(24, int(round(short_side * base_factor * max(0.6, min(1.5, font_scale)))))

    margin_lr = max(24, int(round(width * 0.06)))
    grid_positions = {
        "top-left": (7, "top"), "top-center": (8, "top"), "top-right": (9, "top"),
        "middle-left": (4, "middle"), "center": (5, "middle"), "middle-right": (6, "middle"),
        "bottom-left": (1, "bottom"), "bottom-center": (2, "bottom"), "bottom-right": (3, "bottom"),
    }
    if position in grid_positions:
        alignment, vertical = grid_positions[position]
        if vertical == "top":
            margin_v = int(round(height * (0.14 if height >= width else 0.08)))
        elif vertical == "middle":
            margin_v = 0
        else:
            margin_v = int(round(height * (0.22 if height >= width else 0.10)))
    elif position == "top":
        alignment = 8
        margin_v = int(round(height * (0.14 if height >= width else 0.08)))
    elif position == "middle":
        alignment = 5
        margin_v = 0
    elif position == "seam":
        alignment = 2
        margin_v = int(round(height * 0.58))
    else:
        alignment = 2
        margin_v = int(round(height * (0.22 if height >= width else 0.10)))

    if theme == "box":
        border_style = 3
        outline_px = max(8, int(round(font_size * 0.17)))
        shadow_px = 0
        primary_style = black_ass if is_bright_hex(accent_hex) else white_ass
        outline_style = accent_ass
        back_style = accent_ass
    elif theme == "mrbeast_box":
        border_style = 3
        outline_px = max(8, int(round(font_size * 0.17)))
        shadow_px = 0
        primary_style = white_ass
        outline_style = black_ass
        back_style = black_ass
    elif theme == "clean":
        border_style = 1
        outline_px = max(2, int(round(font_size * 0.065)))
        shadow_px = max(1, int(round(font_size * 0.04)))
        primary_style = soft_white_ass
        outline_style = black_ass
        back_style = shadow_ass
    elif theme == "classic_white":
        border_style = 1
        outline_px = max(3, int(round(font_size * 0.075)))
        shadow_px = max(2, int(round(font_size * 0.055)))
        primary_style = white_ass
        outline_style = black_ass
        back_style = shadow_ass
    elif theme == "neon_glow":
        border_style = 1
        outline_px = max(2, int(round(font_size * 0.055)))
        shadow_px = max(4, int(round(font_size * 0.12)))
        primary_style = white_ass
        outline_style = hex_to_ass_color("#00AAAA", "00")
        back_style = accent_ass
    elif theme == "fire_impact":
        border_style = 1
        outline_px = max(4, int(round(font_size * 0.11)))
        shadow_px = max(3, int(round(font_size * 0.07)))
        primary_style = white_ass
        outline_style = black_ass
        back_style = shadow_ass
    else:
        border_style = 1
        outline_px = max(3, int(round(font_size * 0.095)))
        shadow_px = max(2, int(round(font_size * 0.045)))
        primary_style = white_ass
        outline_style = black_ass
        back_style = shadow_ass

    safe_font = escape_ass_word(font_name) or "Arial Black"

    lines = [
        "[Script Info]",
        "Title: lingkaclips.ai",
        "ScriptType: v4.00+",
        f"PlayResX: {width}",
        f"PlayResY: {height}",
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        f"Style: Default,{safe_font},{font_size},{primary_style},{accent_ass},{outline_style},{back_style},-1,0,0,0,100,100,0,0,{border_style},{outline_px},{shadow_px},{alignment},{margin_lr},{margin_lr},{margin_v},1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]

    prepared = []
    prev_end = 0.0
    for w in words:
        t = escape_ass_word(w["text"])
        if not t:
            continue
        if use_upper:
            t = t.upper()
        st = max(prev_end, float(w["start"]))
        en = max(st + 0.08, float(w["end"]))
        prepared.append({"text": t, "start": st, "end": en})
        prev_end = en

    chunks = build_chunks(prepared, max_words=max_words, max_chars=max_chars)

    for chunk in chunks:
        for i, active in enumerate(chunk):
            ev_start = active["start"]
            if i + 1 < len(chunk) and (chunk[i + 1]["start"] - active["end"]) <= 0.35:
                ev_end = chunk[i + 1]["start"]
            else:
                ev_end = active["end"]
            ev_end = max(ev_start + 0.08, ev_end)

            parts = []
            for j, item in enumerate(chunk):
                txt = item["text"]
                if theme == "box":
                    parts.append(f"{{\\fscx100\\fscy100\\t(0,75,\\fscx110\\fscy110)}}{txt}")
                elif theme == "mrbeast_box":
                    parts.append(f"{{\\1c{accent_ass}\\fscx100\\fscy100\\t(0,75,\\fscx110\\fscy110)}}{txt}{{\\1c{white_ass}\\fscx100\\fscy100}}")
                elif j == i:
                    if theme == "tiktok":
                        parts.append(
                            f"{{\\1c{accent_ass}\\fscx100\\fscy100\\t(0,80,\\fscx117\\fscy117)}}{txt}{{\\1c{white_ass}\\fscx100\\fscy100}}"
                        )
                    elif theme == "clean":
                        parts.append(
                            f"{{\\1c{accent_ass}}}{txt}{{\\1c{soft_white_ass}}}"
                        )
                    elif theme == "classic_white":
                        parts.append(
                            f"{{\\1c{white_ass}\\fscx100\\fscy100\\t(0,80,\\fscx106\\fscy106)}}{txt}{{\\fscx100\\fscy100}}"
                        )
                    elif theme == "neon_glow":
                        parts.append(
                            f"{{\\1c{accent_ass}\\bord{max(3, outline_px)}\\shad{max(5, shadow_px)}\\fscx100\\fscy100\\t(0,80,\\fscx112\\fscy112)}}{txt}{{\\1c{white_ass}\\bord{outline_px}\\shad{shadow_px}\\fscx100\\fscy100}}"
                        )
                    elif theme == "fire_impact":
                        parts.append(
                            f"{{\\1c{accent_ass}\\fscx100\\fscy100\\t(0,80,\\fscx115\\fscy115)}}{txt}{{\\1c{white_ass}\\fscx100\\fscy100}}"
                        )
                    else:
                        parts.append(
                            f"{{\\1c{accent_ass}\\fscx100\\fscy100\\t(0,80,\\fscx112\\fscy112)}}{txt}{{\\1c{white_ass}\\fscx100\\fscy100}}"
                        )
                else:
                    parts.append(txt)

            dialog_text = " ".join(parts)
            lines.append(
                f"Dialogue: 0,{format_ass_time(ev_start)},{format_ass_time(ev_end)},Default,,0,0,0,,{dialog_text}"
            )

    return "\n".join(lines) + "\n"


def build_template_ass(words, width, height, theme, color_hex="", position="template",
                       font_scale=1.0, uppercase_opt=None, max_words_override=0):
    cfg = TEMPLATES[theme]
    short_side = max(320, min(width, height))
    font_size = max(24, int(round(short_side * cfg["size"] * max(0.6, min(1.5, font_scale)))))
    color = color_hex or cfg["color"]
    accent = hex_to_ass_color(color, "00")
    white = "&H00FFFFFF&"
    dark = "&H00100D0B&"
    use_upper = cfg["upper"] if uppercase_opt is None else bool(uppercase_opt)
    max_words = max(1, min(6, max_words_override or cfg["max_words"]))
    align = cfg["anchor"][2]
    ax, ay = cfg["anchor"][:2]
    margin_lr = max(24, int(round(width * min(ax, 1 - ax))))
    margin_v = int(round(height * (ay if align in (7, 8, 9) else 1 - ay)))
    if position != "template":
        top_y = 0.14 if height >= width else 0.08
        bottom_y = 0.78 if height >= width else 0.90
        grid_anchors = {
            "top-left": (0.06, top_y, 7), "top-center": (0.50, top_y, 8), "top-right": (0.94, top_y, 9),
            "middle-left": (0.06, 0.50, 4), "center": (0.50, 0.50, 5), "middle-right": (0.94, 0.50, 6),
            "bottom-left": (0.06, bottom_y, 1), "bottom-center": (0.50, bottom_y, 2), "bottom-right": (0.94, bottom_y, 3),
            "top": (0.50, top_y, 8), "middle": (0.50, 0.50, 5), "seam": (0.50, 0.42, 2), "bottom": (0.50, bottom_y, 2),
        }
        if position in grid_anchors:
            ax, ay, align = grid_anchors[position]
            margin_v = int(round(height * (top_y if align in (7, 8, 9) else (1 - ay if align in (1, 2, 3) else 0))))
    kind = cfg["kind"]
    outline = max(1, round(font_size * (0.055 if kind in ("soft", "karaoke") else 0.10)))
    shadow = max(1, round(font_size * (0.10 if kind == "glow" else 0.035)))
    border = 1
    primary = white
    outline_color = dark
    back = hex_to_ass_color("#FF3028", "30") if kind == "glow" else "&H80000000&"
    if kind == "soft":
        outline_color = hex_to_ass_color("#27272A")
    if kind == "karaoke":
        primary = hex_to_ass_color("#80858F")
    if kind == "stack":
        outline = max(2, round(font_size * 0.065))
    if kind == "grunge":
        shadow = max(4, round(font_size * 0.09))

    lines = [
        "[Script Info]", "Title: lingkaclips.ai template", "ScriptType: v4.00+",
        f"PlayResX: {width}", f"PlayResY: {height}", "WrapStyle: 0", "ScaledBorderAndShadow: yes", "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        f"Style: Default,{escape_ass_word(cfg['font'])},{font_size},{primary},{accent},{outline_color},{back},-1,0,0,0,100,100,0,0,{border},{outline},{shadow},{align},{margin_lr},{margin_lr},{margin_v},1",
        "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    prepared = []
    prev_end = 0.0
    for word in words:
        text = escape_ass_word(word.get("text", ""))
        if not text:
            continue
        if use_upper:
            text = text.upper()
        start = max(prev_end, float(word["start"]))
        end = max(start + 0.08, float(word["end"]))
        prepared.append({"text": text, "start": start, "end": end})
        prev_end = end
    for chunk in build_chunks(prepared, max_words=max_words, max_chars=max(20, max_words * 10)):
        for index, active in enumerate(chunk):
            end = chunk[index + 1]["start"] if index + 1 < len(chunk) and chunk[index + 1]["start"] - active["end"] <= 0.35 else active["end"]
            parts = []
            for word in chunk:
                text = word["text"]
                if word is active:
                    if kind == "glow":
                        tag = f"{{\\1c{accent}\\bord{outline + 2}\\shad{shadow + 3}\\fscx108\\fscy108}}"
                    elif kind in ("side", "punch", "grunge"):
                        tag = f"{{\\1c{accent}\\fscx112\\fscy112}}"
                    elif kind == "karaoke":
                        tag = f"{{\\1c{accent}\\fscx104\\fscy104}}"
                    else:
                        tag = f"{{\\1c{accent}}}"
                    if kind == "mixed" and len(text) > 5:
                        text = f"{{\\fnBebas Neue}}{text}{{\\fnAnton}}"
                    parts.append(f"{tag}{text}{{\\1c{primary}\\fscx100\\fscy100}}")
                else:
                    parts.append(text)
            if kind == "stack" and len(parts) > 1:
                dialog = "\\N".join(parts)
            else:
                dialog = " ".join(parts)
            position_tag = f"{{\\an{align}\\pos({int(round(ax * width))},{int(round(ay * height))})}}"
            lines.append(f"Dialogue: 0,{format_ass_time(active['start'])},{format_ass_time(max(active['start'] + 0.08, end))},Default,,0,0,0,,{position_tag}{dialog}")
    return "\n".join(lines) + "\n"


def load_audio_float32(audio_path, target_sr=16000):
    import numpy as np
    import subprocess
    import wave

    try:
        with wave.open(audio_path, "rb") as wf:
            channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            sr = wf.getframerate()
            raw = wf.readframes(wf.getnframes())

        if sampwidth == 2:
            usable = (len(raw) // 2) * 2
            audio = np.frombuffer(raw[:usable], dtype=np.int16).astype(np.float32) / 32768.0
        elif sampwidth == 1:
            audio = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
        elif sampwidth == 4:
            usable = (len(raw) // 4) * 4
            audio = np.frombuffer(raw[:usable], dtype=np.int32).astype(np.float32) / 2147483648.0
        else:
            raise wave.Error(f"Format bit audio tidak didukung: {sampwidth}")

        if channels > 1:
            frames = (audio.size // channels) * channels
            audio = audio[:frames].reshape(-1, channels).mean(axis=1)

        if sr != target_sr and audio.size > 0:
            new_len = max(1, int(round(audio.size * target_sr / sr)))
            audio = np.interp(
                np.linspace(0, audio.size - 1, new_len),
                np.arange(audio.size),
                audio,
            ).astype(np.float32)

        return np.ascontiguousarray(audio, dtype=np.float32)
    except Exception:
        proc = subprocess.run(
            [
                "ffmpeg", "-nostdin", "-threads", "0", "-i", audio_path,
                "-f", "f32le", "-ac", "1", "-acodec", "pcm_f32le",
                "-ar", str(target_sr), "-",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            check=False,
        )
        if proc.returncode != 0:
            err = proc.stderr.decode("utf-8", errors="replace").strip()[-300:]
            raise RuntimeError(f"Gagal membaca audio lewat FFmpeg: {err}")
        usable = (len(proc.stdout) // 4) * 4
        return np.ascontiguousarray(np.frombuffer(proc.stdout[:usable], dtype=np.float32), dtype=np.float32)


def extract_words(model, audio_data, lang_opt, vad_filter):
    segments, info = model.transcribe(
        audio_data,
        language=lang_opt,
        word_timestamps=True,
        vad_filter=vad_filter,
        vad_parameters={"min_silence_duration_ms": 400} if vad_filter else None,
    )
    words = []
    for seg in segments:
        if getattr(seg, "words", None):
            for w in seg.words:
                txt = escape_ass_word(w.word)
                if txt:
                    words.append({"text": txt, "start": float(w.start), "end": float(w.end)})
        else:
            txt = escape_ass_word(seg.text)
            if txt:
                words.append({"text": txt, "start": float(seg.start), "end": float(seg.end)})
    return words, getattr(info, "language", lang_opt or "id")


def extract_segments(model, audio_data, lang_opt, vad_filter):
    segments, info = model.transcribe(
        audio_data,
        language=lang_opt,
        word_timestamps=False,
        vad_filter=vad_filter,
        vad_parameters={"min_silence_duration_ms": 400} if vad_filter else None,
    )
    out = []
    for seg in segments:
        txt = re.sub(r"\s+", " ", str(seg.text or "")).strip()
        if txt:
            out.append({
                "start": round(float(seg.start), 2),
                "end": round(float(seg.end), 2),
                "text": txt,
            })
    return out, getattr(info, "language", lang_opt or "id")


def cmd_transcribe(args):
    from faster_whisper import WhisperModel

    lang_opt = None if (not args.language or args.language == "auto") else args.language
    print(f"[engine] Memuat model Whisper '{args.model}'...", file=sys.stderr, flush=True)
    model = WhisperModel(args.model, device="cpu", compute_type="int8")

    print("[engine] Membaca audio langsung (tanpa PyAV)...", file=sys.stderr, flush=True)
    audio_data = load_audio_float32(args.audio, target_sr=16000)

    if audio_data.size == 0:
        words, detected_lang = [], (lang_opt or "id")
    else:
        print("[engine] Mentranskrip kata demi kata...", file=sys.stderr, flush=True)
        words, detected_lang = extract_words(model, audio_data, lang_opt, vad_filter=True)
        if not words:
            print("[engine] VAD kosong, mengulang tanpa filter VAD...", file=sys.stderr, flush=True)
            words, detected_lang = extract_words(model, audio_data, lang_opt, vad_filter=False)

    upper_opt = None
    if args.uppercase == "1":
        upper_opt = True
    elif args.uppercase == "0":
        upper_opt = False

    ass_content = build_ass_content(
        words=words,
        width=args.width,
        height=args.height,
        theme=args.theme,
        color_hex=args.color,
        position=args.position,
        font_name=args.font,
        font_scale=args.font_scale,
        uppercase_opt=upper_opt,
        max_words_override=args.max_words,
    )

    out_dir = os.path.dirname(os.path.abspath(args.out_ass))
    os.makedirs(out_dir, exist_ok=True)
    with open(args.out_ass, "w", encoding="utf-8") as f:
        f.write(ass_content)

    preview_text = " ".join(w["text"] for w in words[:40])
    print(json.dumps({
        "ok": True,
        "words": len(words),
        "language": detected_lang,
        "ass_path": args.out_ass,
        "preview": preview_text,
    }, ensure_ascii=False))


def cmd_transcribe_text(args):
    from faster_whisper import WhisperModel

    lang_opt = None if (not args.language or args.language == "auto") else args.language
    print(f"[engine] Memuat model Whisper '{args.model}' untuk analisis AI...", file=sys.stderr, flush=True)
    model = WhisperModel(args.model, device="cpu", compute_type="int8")

    print("[engine] Membaca audio video lokal (tanpa PyAV)...", file=sys.stderr, flush=True)
    audio_data = load_audio_float32(args.audio, target_sr=16000)

    if audio_data.size == 0:
        segs, detected_lang = [], (lang_opt or "id")
    else:
        print("[engine] Mentranskrip kalimat & timestamp...", file=sys.stderr, flush=True)
        segs, detected_lang = extract_segments(model, audio_data, lang_opt, vad_filter=True)
        if not segs:
            print("[engine] VAD kosong, mengulang tanpa filter VAD...", file=sys.stderr, flush=True)
            segs, detected_lang = extract_segments(model, audio_data, lang_opt, vad_filter=False)

    out_dir = os.path.dirname(os.path.abspath(args.out_json))
    os.makedirs(out_dir, exist_ok=True)
    with open(args.out_json, "w", encoding="utf-8") as f:
        json.dump(segs, f, ensure_ascii=False)

    print(json.dumps({
        "ok": True,
        "segments": len(segs),
        "language": detected_lang,
        "json_path": args.out_json,
    }, ensure_ascii=False))


def cmd_detect_face(args):
    model_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "face_detection_yunet_2026may.onnx")
    os.environ.setdefault("OPENCV_FORCE_DNN_ENGINE", "4")
    import cv2

    cap = cv2.VideoCapture(args.video)
    if not cap.isOpened():
        print(json.dumps({"ok": False, "found": False, "cx": 0.5, "cy": 0.34, "reason": "cannot_open"}))
        return

    if not os.path.isfile(model_path):
        cap.release()
        print(json.dumps({"ok": False, "found": False, "cx": 0.5, "cy": 0.34, "reason": "yunet_model_missing"}))
        return
    try:
        detector = cv2.FaceDetectorYN.create(model_path, "", (640, 640), 0.80, 0.30, 5000)
    except Exception as exc:
        cap.release()
        print(json.dumps({"ok": False, "found": False, "cx": 0.5, "cy": 0.34, "reason": f"yunet_init_failed: {exc}"}))
        return

    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    max_samples = max(6, min(24, args.samples))
    if total_frames > 0:
        indices = sorted({int(i * (total_frames - 1) / max(1, max_samples - 1)) for i in range(max_samples)})
    else:
        indices = list(range(0, max_samples * 15, 15))

    detections = []
    for sample_idx, idx in enumerate(indices):
        cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
        ret, frame = cap.read()
        if not ret or frame is None:
            continue
        fh, fw = frame.shape[:2]
        if fw <= 0 or fh <= 0:
            continue
        scale = 960.0 / fw if fw > 960 else 1.0
        small = cv2.resize(frame, (int(fw * scale), int(fh * scale))) if scale < 1.0 else frame
        sh, sw = small.shape[:2]
        detector.setInputSize((sw, sh))
        _, faces = detector.detect(small)
        frame_detections = []
        if faces is not None:
            for face in faces:
                fx, fy, fbw, fbh = [max(0.0, float(v)) for v in face[:4]]
                confidence = float(face[-1])
                if confidence < 0.80 or fbw < 20 or fbh < 20:
                    continue
                frame_detections.append({
                    "frame": sample_idx,
                    "cx": (fx + fbw / 2.0) / sw,
                    "cy": (fy + fbh / 2.0) / sh,
                    "w": fbw / sw,
                    "h": fbh / sh,
                    "area": (fbw * fbh) / (sw * sh),
                    "confidence": confidence,
                })
        detections.extend(frame_detections)

    cap.release()
    if not detections:
        print(json.dumps({"ok": True, "found": False, "faces": [], "cx": 0.5, "cy": 0.34, "samples": 0}))
        return

    if args.multi:
        # Build stable spatial clusters across sampled frames, then keep the two
        # most supported/dominant positions for the split podcast layout.
        clusters = []
        ordered = sorted(detections, key=lambda item: item["area"], reverse=True)
        for seed in ordered:
            radius_x = max(0.075, seed["w"] * 1.35)
            radius_y = max(0.10, seed["h"] * 1.45)
            by_frame = {}
            for item in detections:
                if abs(item["cx"] - seed["cx"]) <= radius_x and abs(item["cy"] - seed["cy"]) <= radius_y:
                    old = by_frame.get(item["frame"])
                    if old is None or item["area"] > old["area"]:
                        by_frame[item["frame"]] = item
            cluster = list(by_frame.values())
            if len(cluster) < min(2, max(1, len(indices) // 8)):
                continue
            median_x = float(statistics.median(item["cx"] for item in cluster))
            median_y = float(statistics.median(item["cy"] for item in cluster))
            if any(abs(median_x - c["cx"]) <= max(0.075, c["w"] * 1.35) and
                   abs(median_y - c["cy"]) <= max(0.10, c["h"] * 1.45) for c in clusters):
                continue
            clusters.append({
                "cx": median_x, "cy": median_y,
                "w": float(statistics.median(item["w"] for item in cluster)),
                "h": float(statistics.median(item["h"] for item in cluster)),
                "area": float(statistics.median(item["area"] for item in cluster)),
                "samples": len(cluster),
            })
        clusters.sort(key=lambda item: (item["samples"], item["area"]), reverse=True)
        faces = sorted(clusters[:2], key=lambda item: item["cx"])
        print(json.dumps({"ok": True, "found": len(faces) >= 2, "faces": faces,
                          "cx": faces[0]["cx"] if faces else 0.5,
                          "cy": faces[0]["cy"] if faces else 0.34,
                          "samples": sum(item["samples"] for item in faces)}))
        return

    # Fixed facecams recur at the same screen location; moving game characters do not.
    # Choose the spatial cluster present in the most distinct sampled frames.
    best_cluster = []
    best_score = (-1, -1.0)
    for seed in detections:
        radius_x = max(0.075, seed["w"] * 1.35)
        radius_y = max(0.10, seed["h"] * 1.45)
        by_frame = {}
        for item in detections:
            if abs(item["cx"] - seed["cx"]) <= radius_x and abs(item["cy"] - seed["cy"]) <= radius_y:
                old = by_frame.get(item["frame"])
                if old is None or item["area"] > old["area"]:
                    by_frame[item["frame"]] = item
        cluster = list(by_frame.values())
        mean_area = sum(item["area"] for item in cluster) / max(1, len(cluster))
        edge_scores = [
            1.0 - min(1.0, min(item["cx"], 1.0 - item["cx"], item["cy"], 1.0 - item["cy"]) / 0.35)
            for item in cluster
        ]
        mean_edge_score = sum(edge_scores) / max(1, len(edge_scores))
        score = (len(cluster) + mean_edge_score * 1.5, len(cluster), mean_edge_score, mean_area) if args.prefer_edges else (len(cluster), mean_area)
        if score > best_score:
            best_score = score
            best_cluster = cluster

    required_support = min(2, max(1, len(indices) // 8))
    if len(best_cluster) < required_support:
        print(json.dumps({"ok": True, "found": False, "cx": 0.5, "cy": 0.34, "samples": len(best_cluster)}))
        return

    cx = round(max(0.04, min(0.96, float(statistics.median(item["cx"] for item in best_cluster)))), 4)
    cy = round(max(0.04, min(0.96, float(statistics.median(item["cy"] for item in best_cluster)))), 4)
    fw = round(float(statistics.median(item["w"] for item in best_cluster)), 4)
    fh = round(float(statistics.median(item["h"] for item in best_cluster)), 4)
    print(json.dumps({"ok": True, "found": True, "cx": cx, "cy": cy, "w": fw, "h": fh, "samples": len(best_cluster)}))


def main():
    parser = argparse.ArgumentParser(description="lingkaclips.ai Python engine")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_tr = sub.add_parser("transcribe")
    p_tr.add_argument("--audio", required=True)
    p_tr.add_argument("--out-ass", required=True)
    p_tr.add_argument("--model", default="base")
    p_tr.add_argument("--language", default="id")
    p_tr.add_argument("--theme", default="hormozi")
    p_tr.add_argument("--color", default="")
    p_tr.add_argument("--width", type=int, default=720)
    p_tr.add_argument("--height", type=int, default=1280)
    p_tr.add_argument("--position", default="bottom")
    p_tr.add_argument("--font", default="Arial Black")
    p_tr.add_argument("--font-scale", type=float, default=1.0)
    p_tr.add_argument("--uppercase", default="")
    p_tr.add_argument("--max-words", type=int, default=0)
    p_tr.set_defaults(func=cmd_transcribe)

    p_tt = sub.add_parser("transcribe-text")
    p_tt.add_argument("--audio", required=True)
    p_tt.add_argument("--out-json", required=True)
    p_tt.add_argument("--model", default="base")
    p_tt.add_argument("--language", default="id")
    p_tt.set_defaults(func=cmd_transcribe_text)

    p_df = sub.add_parser("detect-face")
    p_df.add_argument("--video", required=True)
    p_df.add_argument("--samples", type=int, default=16)
    p_df.add_argument("--prefer-edges", action="store_true")
    p_df.add_argument("--multi", action="store_true")
    p_df.set_defaults(func=cmd_detect_face)

    args = parser.parse_args()
    try:
        args.func(args)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
