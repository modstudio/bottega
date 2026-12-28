UPDATE agent
   SET model = 'gpt-6.2-sol'
 WHERE name = 'codex'
   AND model = 'gpt-5.6-sol'
   AND probed_at IS NULL;
