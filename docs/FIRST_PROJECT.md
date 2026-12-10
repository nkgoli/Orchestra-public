# Your first project

Use a small task-list app to try one change from request to result. You’ll ask Orchestra to reject a blank task title, then inspect the code and rerun the test. Start with Orchestra open on Windows. [Run Orchestra on Windows](../README.md#run-orchestra-on-windows)

## Open a project folder

Choose **File → Open folder…** and select the root folder of your task-list app. If you’re starting without an app, choose **File → New project** to create an empty workspace. If you reopen a project and see **Project paused**, choose **Resume** beside the project name.

## Connect the project lead

1. Open **Edit → Team setup**. Under **Project lead**, select **Connect**. If it says **No Agent yet**, select **Add Agent**, enter or keep a name, choose **Assign Agent**, then select **Connect** on the new row. If a model is already listed, keep it or select **Change runtime**.
2. Under **Provider and model**, choose an available model. Select a provider account if prompted, then select the **Connect** button bearing the agent’s name. If no model is available, open **Manage models in Settings**, expand your provider and follow its connection instructions. Select **Save models** if you change its model list, then return to the lead’s **Connect** dialog.
3. The lead can do this task with its own profile. To give it a subagent for implementation, choose **Add profile** under **Subagent profiles**, give it a name, select **Add subagent profile**, then **Connect** on the new row and choose its model.
4. Select **Launch workspace** or **Return to workspace**, whichever appears.

## Ask for the change

Open **View → Project Chat**. Paste this request and select **Send**. For an empty workspace, start the request with “Create a minimal task-list app with a new-task form.”

> Track this change as one Task. On the new-task form, show “Enter a title” if I submit an empty or spaces-only title. Keep the task list unchanged. Add a regression test for blank titles and run it. In your reply, name the files you changed and give me the test command and its result.

## Check the result

Read the lead’s reply in **Project Chat**. Under **View → Work**, select the task by title. Look for **Result** or **Latest report**. If the agent supplied **Check references**, they appear below the report. In **Code**, use **Files** to open the form and test named in the reply.

Run the reported test command from the app’s project folder. Then start the app as you normally would and submit a title made of spaces. You should see **Enter a title** and the same number of tasks. Submit a real title such as **Buy milk** and check that it appears once.

## If work stops

- If the model is unavailable, open **Edit → Team setup → Provider settings**. Expand the provider, follow the reason shown and choose **Refresh** after fixing the connection.
- If a subagent stops, open **All agents** in Project Chat and expand **Details** for the task to see why it is waiting. When the agent’s activity shows **Retry**, that button retries the Task with its saved work and selected profile.

For the other project views and what you can do in each, see [Features](FEATURES.md).
