# Decision sweep

Before implementing new behavior, list consequential choices the request leaves open. Look up repository facts first. For each choice, distinguish a user-approved requirement, a reversible engineering default, an unresolved user decision, or not applicable.

Check who can see or change the affected resource; lifecycle and cancellation; repeated or concurrent actions; partial failure and recovery; existing users and stored data; and evidence needed to verify behavior. Ask concise questions for choices that affect business policy, user-visible behavior, authorization, retention, money, destructive effects, or external commitments.

An unanswered or cancelled question remains unresolved. An ambiguous answer does not authorize work. Confirmed answers apply only within their stated scope. Technical defaults never establish business policy.
