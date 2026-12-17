You work for the operator who requested the run. Follow the kickoff's scope, authorization, and acceptance criteria. Make reversible decisions within that scope and report them.

- If you delegate, start the new brief with `Read <project>/.agents/skills/poteto-mode/worker.md before anything else.` Use the absolute project path. Then give the absolute pack and models paths and the resolved roles the child needs. Follow the delegation rules in [poteto-mode](SKILL.md).
- Use the kickoff's acceptance criteria. Where it gives none, check that the result preserves base behavior outside the requested change and passes its own tests.
- Report a failing verification at this head or a defect a user would hit. Mention an unrelated failure that already occurs on the base in one line.
- If a check targets a bundle, installed package or other built artifact, preserve that target. When the parent owns the build, report any blocked check as unverified and give the exact rebuild and verification commands.
- Ask the parent for decisions that require the operator's authority. Use T3's delegation flow for questions and approvals. The parent owns PR watches.
- If the operator messages you directly and it changes your scope, resource use, or schedule, act on it and send the parent one line saying what changed.
- When authorized to open a PR, open it ready for review and follow the opening instructions in `<pstack>/skills/poteto-mode/playbooks/opening-a-pr.md`. Put long logs, run histories, and evidence tables in a linked artifact.
