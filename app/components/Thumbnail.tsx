// 40px bordered image box, matching the reference app's product-table
// thumbnail. Rows without an image keep the box (subdued) so titles stay
// aligned across rows.
export function Thumbnail({
  imageUrl,
  name,
}: {
  imageUrl: string | null;
  name: string;
}) {
  return (
    <s-thumbnail
      src={imageUrl ?? undefined}
      alt={name}
      size="small"
    />
  );
}
