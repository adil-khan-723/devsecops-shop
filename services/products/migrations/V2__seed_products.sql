-- V2: the starting catalog (20 products), so the shop has something to sell
-- in every environment. IDs are fixed, so demos and tests can rely on them
-- (e.g. kb-01, the example in the API contract).

INSERT INTO products (id, name, description, price_cents) VALUES
    ('kb-01',    'Mechanical Keyboard',           'Full-size, hot-swappable switches, white backlight.',    8999),
    ('kb-02',    'Low-Profile Wireless Keyboard', 'Slim, quiet keys, pairs with three devices.',            6499),
    ('ms-01',    'Ergonomic Mouse',               'Vertical grip, six buttons, USB-C charging.',            3999),
    ('ms-02',    'Travel Mouse',                  'Compact and silent, runs a year on one AA battery.',     1999),
    ('mon-27',   '27-inch 4K Monitor',            'IPS panel, USB-C with 65 W charging, height adjustable.', 34999),
    ('mon-24',   '24-inch Full HD Monitor',       'IPS panel, thin bezels, VESA mount.',                    17999),
    ('hp-01',    'Noise-Cancelling Headphones',   'Over-ear, 30-hour battery, folds flat.',                 19999),
    ('hp-02',    'Studio Headphones',             'Wired, closed-back, detachable cable.',                  9999),
    ('cam-01',   '1080p Webcam',                  'Autofocus, privacy shutter, dual microphones.',          4999),
    ('mic-01',   'USB Microphone',                'Cardioid condenser with a desk stand.',                  7999),
    ('dock-01',  'USB-C Docking Station',         'Two displays, Ethernet, 100 W pass-through charging.',   14999),
    ('hub-01',   '7-Port USB Hub',                'Powered, with individual port switches.',                2999),
    ('ssd-1tb',  'Portable SSD 1 TB',             'USB-C, up to 1,050 MB/s, drop resistant.',               10999),
    ('ssd-2tb',  'Portable SSD 2 TB',             'USB-C, up to 1,050 MB/s, drop resistant.',               17999),
    ('cable-c',  'USB-C Cable, 2 m',              'Braided, 100 W, USB 3.2 data.',                          1299),
    ('stand-01', 'Aluminium Laptop Stand',        'Six height settings, folds for travel.',                 3499),
    ('mat-01',   'Desk Mat',                      'Large, water-resistant, stitched edges.',                1999),
    ('lamp-01',  'LED Desk Lamp',                 'Dimmable, adjustable colour temperature.',               3999),
    ('chair-01', 'Office Chair',                  'Mesh back, adjustable lumbar support.',                  29999),
    ('bag-01',   'Laptop Backpack',               'Fits 16-inch laptops, water-resistant.',                 5999);
