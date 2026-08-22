/** Centered help line with consistent page-bottom spacing, like the admin's
 *  native FooterHelp. The stack centers the text block; textAlign keeps the
 *  lines themselves centered when the sentence wraps on phones. */
export function FooterHelp() {
  return (
    <s-stack alignItems="center" paddingBlock="large">
      <div style={{ textAlign: "center" }}>
        <s-text color="subdued">
          Need any help?{" "}
          <s-link href="https://github.com/ifrederico/quadru/issues">Open an issue</s-link>
          , and we&rsquo;re happy to help.
        </s-text>
      </div>
    </s-stack>
  );
}
