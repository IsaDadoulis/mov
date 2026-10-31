import os
from PIL import Image, ImageSequence

box_ico_path = r"E:\src\mov\other-licenses\7zstub\firefox\setup.ico"
bird_ico_path = r"E:\src\mov\browser\branding\unofficial\firefox.ico"
output_dir = r"E:\src\mov\other-licenses\7zstub\firefox"

def get_largest_frame(ico_path):
    img = Image.open(ico_path)
    largest = None
    max_area = 0
    for frame in ImageSequence.Iterator(img):
        area = frame.width * frame.height
        if area > max_area:
            max_area = area
            largest = frame.copy()
    return largest.convert("RGBA").resize((256, 256), Image.Resampling.LANCZOS)

# 1. Load largest frames (256x256)
box_frame = get_largest_frame(box_ico_path)
bird_frame = get_largest_frame(bird_ico_path)

# 2. Base canvas
canvas = Image.new("RGBA", (256, 256), (0, 0, 0, 0))

# 3. Extract the open lid rim (top Y: 0 to 62)
back_lid = box_frame.crop((0, 0, 256, 62))

# 4. Extract the front container box (bottom Y: 125 to 256)
front_box = box_frame.crop((0, 125, 256, 256))

# 5. Scale and center the bird
bird_scaled = bird_frame.resize((185, 185), Image.Resampling.LANCZOS)
bird_pos = (35, 12)  # Centered horizontally, nestled into the box

# 6. Composite layers: Back Lid -> Mov Bird -> Front Box
canvas.paste(back_lid, (0, 0), back_lid)
canvas.paste(bird_scaled, bird_pos, bird_scaled)
canvas.paste(front_box, (0, 125), front_box)

# 7. Save PNG and Multi-resolution ICO
png_out = os.path.join(output_dir, "setup_mov.png")
ico_out = os.path.join(output_dir, "setup.ico")

canvas.save(png_out, format="PNG")
canvas.save(
    ico_out,
    format="ICO",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
)

print(f"Generated successfully: {ico_out}")