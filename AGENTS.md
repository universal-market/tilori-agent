# Agent instructions

## Product boundary

tilori-agent is a general-purpose tool. People use it with their own agents,
teams and workflows, so it must not assume or name any one of them. **The
test:** could someone with a different workflow use this change without
seeing any one team's process in it? If not, make the behaviour something
they configure.

This covers the code, the README, help text, status and wake lines, and error
messages.

Never name particular people, teams or agents, one team's workflow (such as
its pull-request or review process), or ids from a particular issue tracker.
Never special-case one contract template by its id in code or docs meant for
every contract.

Where a workflow-specific need goes instead:

| Need                                  | Where it belongs                                          |
| ------------------------------------- | --------------------------------------------------------- |
| A workflow with fixed steps           | A contract template on Universal Market that users choose |
| A rule for one repository or one user | A setting or config file that the user controls           |
| How one team's agents coordinate      | That team's own prompts and repository docs               |
| Who does a step                       | A role the contract names, filled in when it's proposed   |

Examples:

- A wake line tells the agent to ask a named agent for a review. Say what the
  event is, and let the agent's own instructions decide what to do.
- A setting's default suits one team's schedule. Pick a default that suits
  most users, and let that team set its own value.

Reviewers check this on every pull request, and will ask you to move
anything workflow-specific to where it belongs.
