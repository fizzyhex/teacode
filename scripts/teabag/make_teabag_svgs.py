"""Generates the file-drop overlay's teabag and mug SVG layers
(crates/teacode-ui/assets/teabag/): flat cel tones with hand-cut shadow shapes
and no outlines. Each file is one colour; teabag.rs tints and stacks them.

    python scripts/teabag/make_teabag_svgs.py [out_dir]
"""
import os
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(__file__), "..", "..", "crates", "teacode-ui", "assets", "teabag")


def svg(name, paths, w=160, h=200):
    body = "".join('<path d="%s"/>' % " ".join(d.split()) for d in paths)
    open(os.path.join(OUT, name + ".svg"), "w", newline="\n").write(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" fill="currentColor">%s</svg>\n'
        % (w, h, body))


# Mug: rim ellipse (72,128) 40x9, opening 35x6.5, base ellipse (72,182) 40x9.
# Light comes from the upper left.

# --- behind the bag ---
svg("mug-shadow", ["M24,191A50,6.5,0,1,0,124,191A50,6.5,0,1,0,24,191Z"])
svg("mug-rim", ["M32,128A40,9,0,1,0,112,128A40,9,0,1,0,32,128Z"])
svg("mug-inside", ["M37,128A35,6.5,0,1,0,107,128A35,6.5,0,1,0,37,128Z"])
# The far wall catches the light on its right, above the tea.
svg("mug-inside-lit", ["M70,121.6 C84,121.4 100,123.2 106,127 C100,126 92,125.6 84,125.8 C79,124.4 74,123.4 70,121.6Z"])

# --- tea, over the bag ---
svg("tea", ["M39,130.5A33,5.5,0,1,0,105,130.5A33,5.5,0,1,0,39,130.5Z"])
svg("tea-shade", ["M39,130.5A33,5.5,0,0,1,105,130.5 C97,127.8 88,127.2 79,127.6 C68,127.9 60,127.4 52,128.4 C46,129 42,129.6 39,130.5Z"])
svg("tea-gleam", ["M45,131.6 C49,129.6 55,128.8 60,128.9 C57,130.2 51,131.4 45,131.6Z",
                  "M63,128.6 C65,128.1 67.5,128 69,128.2 C67.5,128.8 65,129.1 63,128.6Z"])

# --- the mug's front, over the bag ---
handle = """M110,139 C127,133.5 141,142 138.5,157.5 C136.5,168.5 124,174.5 110,171
            L110,164 C120,166 128,162 129,155 C130,147.5 121,145 110,148Z"""
svg("mug-body", ["M32,128H37A35,6.5,0,0,0,107,128H112V182A40,9,0,0,1,32,182Z", handle])
svg("mug-light", [
    # Lit flank, its edge cut by hand.
    """M32,128A40,9,0,0,0,50,135.5 C46.5,144 53,152 48.5,161 C45,168 50,177 47,189
       A40,9,0,0,1,32,182Z""",
    # Top of the handle.
    "M113,140.6 C121,137.8 129,138.2 134,142.4 C127.5,140.8 120.5,141.2 113,143.2Z",
])
svg("mug-shade", [
    # Shadow side, with a wavy terminator.
    """M86,136.6 C92,144 84,151 90,159 C95,166 88,174 93,189.6
       A40,9,0,0,0,112,182V128A40,9,0,0,1,86,136.6Z""",
    # Shadow cast by the lip across the middle.
    "M50,135.5 C62,137.4 76,137.6 86,136.6 C80,139.4 70,140.6 62,139.6 C57,139 53,137.6 50,135.5Z",
    # Underside of the handle.
    "M138.5,151 C139,164 127,174 110,171 L110,164 C121,166 128.5,161.5 129,154 C132,155 135.5,153.6 138.5,151Z",
])
svg("mug-deep", [
    # Core shadow down the far edge.
    "M104.5,133.4 C108.5,146 105,160 109,170 C110.5,175 109,180 109.6,184.8 A40,9,0,0,0,112,182V128A40,9,0,0,1,104.5,133.4Z",
    # Inside of the handle loop.
    "M110,148 C121,145 128,147.5 129,153.5 C125.5,150.2 118,149.8 110,152Z",
    # Where the mug meets the table.
    "M58,190.4 C74,189 92,186.6 104,186.4 A40,9,0,0,1,72,191 C67,191 62,190.8 58,190.4Z",
])
svg("mug-lip", ["M32,128A40,9,0,0,0,112,128H107A35,6.5,0,0,1,37,128Z"])
svg("mug-spec", [
    "M38,140 C40,139 42,140.5 41.5,146 C41,155 41.6,164 40,170.5 C38.4,166 37.8,152 38,140Z",
    "M39.2,175 C40.8,174.6 41.6,175.6 41,178.4 C40.2,179.6 39,178.6 39.2,175Z",
    "M36,131.6 C40,133.4 45,134.6 50,135 C46,135.8 40,135.2 36,133.2Z",
])

# --- the bag (48x128, held at its centre) ---
B = dict(w=48, h=128)
svg("bag", ["M17,84H31L37,90V114.5A3.5,3.5,0,0,1,33.5,118H14.5A3.5,3.5,0,0,1,11,114.5V90Z"], **B)
svg("bag-shade", [
    "M28,95 C31.5,100 27,106 30.5,111.5 C31.5,114.5 29.5,116.5 27,118 H33.5A3.5,3.5,0,0,0,37,114.5V95Z",
    "M11,92.5 C20,93.4 28,92.4 37,92.5 V94.5 C28,95 20,94.2 11,94.5Z",
    "M31,84L37,90H31Z",
], **B)
svg("bag-light", [
    "M14,97 C16,96.4 17.2,98 16.6,103 C16,108 16.2,111 14.6,113.4 C13.4,110 13.4,103 14,97Z",
    "M17,84L11,90H17Z",
], **B)
open(os.path.join(OUT, "tag.svg"), "w", newline="\n").write(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 128" fill="currentColor">'
    '<path d="M23.25,67h1.5V84.5h-1.5Z"/>'
    '<path fill-rule="evenodd" d="M18,53H30A2,2,0,0,1,32,55V66A2,2,0,0,1,30,68H18A2,2,0,0,1,16,66V55A2,2,0,0,1,18,53Z'
    'M22.5,58.5a1.5,1.5,0,1,0,3,0a1.5,1.5,0,1,0,-3,0Z"/></svg>\n')
svg("tag-shade", ["M32,58.5 C30.5,63 26,66.4 19,68 H30A2,2,0,0,0,32,66Z"], **B)

print("ok")
