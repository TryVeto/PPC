# Reporting a rollout

**Request:** “Where do the import and rollout stand?”

**Verified input:** The import pull request is merged and its integration test passed. An isolated rollout job is running. Production promotion is waiting for the board owner to select a deployment window. No production job has been started.

**Update:**

```text
IMPORT
Connector patch       DONE     Merged; integration test passed
Isolated rollout      RUNNING  Checking the test instance
Production rollout    WAITING  Needs a deployment window

NEEDS YOU
Deployment window     WAITING  Pick a time for the production rollout
```
