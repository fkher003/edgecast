-- Runs once on first container start (empty data volume).
-- The main DB (edgecast) is created by POSTGRES_DB; integration tests use a separate DB
-- so `npm test` never touches dev data.
CREATE DATABASE edgecast_test OWNER edgecast;
