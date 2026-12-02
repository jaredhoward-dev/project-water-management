-- 434_analyst_role — the `analyst` role, between viewer and editor (issue
-- #960; docs/security.md § Authorization, docs/data-model.md § Roles and
-- access, § Teams).
--
-- An analyst reads everything a viewer reads and makes, edits and runs team
-- scenarios, but never changes a project's data or baseline. The effective
-- project order becomes
--   farmer < contributor < viewer < analyst < editor < owner
-- and the team order viewer < analyst < member < admin. A team analyst is a
-- project analyst on every team project (435's app_project_role).
--
-- 'analyst' sorts *above* viewer, unlike farmer and contributor (019, 044):
-- every `app_has_role(…, 'viewer')` read admits an analyst without being
-- touched, and every `app_has_role(…, 'editor')` write still refuses them.
-- 435 adds the few writes an analyst may make (their team scenarios and
-- those scenarios' runs) as extra permissive policies only, and teaches the
-- functions that map a team role or list the roles one by one about the new
-- value.
--
-- Its own file because an enum value added inside a transaction can't be
-- *used* until that transaction commits, and the migration runner wraps each
-- file in one (as 044 did for 045).

ALTER TYPE project_role ADD VALUE IF NOT EXISTS 'analyst' BEFORE 'editor';
ALTER TYPE team_role ADD VALUE IF NOT EXISTS 'analyst' BEFORE 'member';
