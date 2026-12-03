-- Several projects (companies) share the application: each entry, cash movement, customer and quote belongs to one project.
-- The administrator decides who works on which project, and with which access: 1 own cash box, 2 manager (general box, sees all).
CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#0f7a55',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX projects_name ON projects(name COLLATE NOCASE);
INSERT INTO projects(name, color, created_at) VALUES
  ('TES-HOME','#0f7a55','2026-12-03T00:00:00.000Z'),
  ('Zedeka','#3b82f6','2026-12-03T00:00:00.000Z'),
  ('GreenInvert','#14b8a6','2026-12-03T00:00:00.000Z'),
  ('Point de recharge','#f97316','2026-12-03T00:00:00.000Z');

CREATE TABLE project_members (
  project_id INTEGER NOT NULL REFERENCES projects(id),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access INTEGER NOT NULL CHECK (access IN (1,2)),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members(user_id);

-- Anything recorded before projects existed belongs to TES-HOME, and so does the access given until now.
ALTER TABLE entries ADD COLUMN project_id INTEGER REFERENCES projects(id);
ALTER TABLE transfers ADD COLUMN project_id INTEGER REFERENCES projects(id);
ALTER TABLE clients ADD COLUMN project_id INTEGER REFERENCES projects(id);
ALTER TABLE quotes ADD COLUMN project_id INTEGER REFERENCES projects(id);
UPDATE entries SET project_id=(SELECT id FROM projects WHERE name='TES-HOME');
UPDATE transfers SET project_id=(SELECT id FROM projects WHERE name='TES-HOME');
UPDATE clients SET project_id=(SELECT id FROM projects WHERE name='TES-HOME');
UPDATE quotes SET project_id=(SELECT id FROM projects WHERE name='TES-HOME');
INSERT INTO project_members(project_id, user_id, access)
  SELECT p.id, u.id, u.access FROM users u JOIN projects p ON p.name='TES-HOME' WHERE u.role='member' AND u.access>0;

CREATE INDEX entries_project ON entries(project_id, date);
CREATE INDEX transfers_project ON transfers(project_id, status);
CREATE INDEX clients_project ON clients(project_id);
-- A quote number is unique within its project: two companies may both have a D-2026-001.
DROP INDEX quotes_reference;
CREATE UNIQUE INDEX quotes_reference ON quotes(project_id, reference COLLATE NOCASE);
