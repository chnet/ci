# Diagrams

## Rule

| Diagram          | Tool    | File                         | Used in                        |
| ---------------- | ------- | ---------------------------- | ------------------------------ |
| Context          | draw.io | `context.drawio.svg`         | chapter 3, Context and Scope   |
| Building blocks  | draw.io | `building-blocks.drawio.svg` | chapter 5, Building Block View |
| Deployment       | draw.io | `deployment.drawio.svg`      | chapter 7, Deployment View     |
| Flows, sequences | Mermaid | inline in the Markdown page  | chapter 6, Runtime View        |

## draw.io Diagrams

- Draw context, building blocks and deployment in draw.io, with the current AWS
  architecture icon library of draw.io (More Shapes, AWS). Do not mix in old AWS icon sets.
- Save each one as an editable SVG (`<name>.drawio.svg`). The file is the draw.io source and
  the picture at the same time, so they cannot drift apart.
- Embed it in Markdown as an image: `![Deployment](diagrams/deployment.drawio.svg)`.
- Show accounts, environments and services by role. No account numbers, ARNs, IP addresses,
  host names, e-mail addresses or person names in a diagram.
- Change the diagram in the same commit as the change it describes.

## Mermaid Flows

- Flows (sequences, state changes, decision paths) are Mermaid code blocks inside the page
  that explains them, so they are reviewed as text in the diff.
- Keep one flow per diagram; split a flow that does not fit on one screen.
