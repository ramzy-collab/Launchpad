-- The browser a sign-in was made in (a hash of its __Host-fl_browser cookie), so logging out ends every
-- sign-in made there, including an earlier person's that a later sign-in left behind. Apex and admin
-- sessions only: handed-over sessions go with their parent.
ALTER TABLE sessions ADD COLUMN browser_id TEXT;
CREATE INDEX idx_sessions_browser ON sessions(browser_id);
