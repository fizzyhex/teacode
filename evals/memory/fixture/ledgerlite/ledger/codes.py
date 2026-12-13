"""Chart of accounts (GL) and the SKU catalog codes."""

GL_CODES = {
    "5300": "Plumbing systems",
    "5310": "Pumps & fittings",
    "5320": "Pipe & lagging",
    "5400": "HVAC systems",
    "5410": "HVAC controls",
    "5420": "Condensate & drain",
    "5500": "Electrical systems",
    "5510": "Lighting & ballasts",
    "5520": "Cabling",
    "5600": "Roofing systems",
    "5610": "Gutters & drainage",
    "5620": "Flashing & sealant",
}

# Child code -> parent code (a code ending in 00 is a system).
GL_PARENT = {
    "5310": "5300", "5320": "5300",
    "5410": "5400", "5420": "5400",
    "5510": "5500", "5520": "5500",
    "5610": "5600", "5620": "5600",
}

# SKU code -> (name, parent SKU code; "" for a top-level group)
SKU_CODES = {
    "10000": ("Plumbing supplies", ""),
    "10100": ("Copper pipe 15mm", "10000"),
    "10200": ("Fittings", "10000"),
    "10210": ("Copper elbow 15mm", "10200"),
    "20000": ("Electrical supplies", ""),
    "20100": ("Cable 2.5mm", "20000"),
    "20300": ("Lighting", "20000"),
    "20301": ("LED downlight", "20300"),
}
