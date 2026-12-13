CREATE TABLE skus (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent TEXT NOT NULL
);

INSERT INTO skus (code, name, parent) VALUES ('10000', 'Plumbing supplies', '');
INSERT INTO skus (code, name, parent) VALUES ('10100', 'Copper pipe 15mm', '10000');
INSERT INTO skus (code, name, parent) VALUES ('10200', 'Fittings', '10000');
INSERT INTO skus (code, name, parent) VALUES ('10210', 'Copper elbow 15mm', '10200');
INSERT INTO skus (code, name, parent) VALUES ('20000', 'Electrical supplies', '');
INSERT INTO skus (code, name, parent) VALUES ('20100', 'Cable 2.5mm', '20000');
INSERT INTO skus (code, name, parent) VALUES ('20300', 'Lighting', '20000');
INSERT INTO skus (code, name, parent) VALUES ('20301', 'LED downlight', '20300');
