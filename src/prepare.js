import { buildRecord, isDuplicate } from "./bluesky/embed.js";
import { buildPost } from "./linkedin/posts.js";

export async function prepareLinkedIn({ session, cp, read, card, image, visibility, resume }) {
  const { personUrn: authorUrn, client } = session;
  let content;
  if (cp.images) {
    const images = [];
    for (const asset of cp.assets) {
      const id = await client.uploadImage(authorUrn, await read(asset), asset.contentType);
      images.push({ id, altText: asset.alt });
    }
    content = images.length === 1 ? { media: images[0] } : { multiImage: { images } };
  } else if (cp.video) {
    const [asset] = cp.assets;
    const id = await client.uploadVideo(authorUrn, resume ? undefined : await read(asset), resume ? { resume } : {
      lang: cp.lang,
      captions: asset.captions && await read(asset.captions),
      thumbnail: asset.thumbnail && await read(asset.thumbnail),
    });
    content = { media: { id, altText: asset.alt } };
  }
  const thumbnail = image ? await client.uploadImage(authorUrn, image.bytes, image.contentType) : undefined;
  return buildPost({ authorUrn, text: cp.text, link: cp.link, ...card, thumbnail, visibility, content });
}

export async function prepareBluesky({ session: { client }, cp, read, card, image, now, resume }) {
  let embed;
  if (cp.images) {
    const images = [];
    for (const asset of cp.assets) {
      const blob = await client.uploadBlob(await read(asset), asset.contentType);
      images.push({ image: blob, alt: asset.alt, aspectRatio: asset.aspectRatio });
    }
    embed = { $type: "app.bsky.embed.images", images };
  } else if (cp.video) {
    const [asset] = cp.assets;
    const video = await client.uploadVideo(resume ? undefined : await read(asset), resume);
    embed = { $type: "app.bsky.embed.video", video, alt: asset.alt, aspectRatio: asset.aspectRatio };
    if (asset.captions) {
      const file = await client.uploadBlob(await read(asset.captions), "text/vtt");
      embed.captions = [{ lang: cp.lang ?? "en", file }];
    }
  }
  const dup = isDuplicate(await client.recentPosts(), { text: cp.text, link: cp.link, embed, textOnly: !cp.link && !embed });
  if (dup) return { dup };
  const thumb = image ? await client.uploadBlob(image.bytes, image.contentType) : undefined;
  return { body: buildRecord({ text: cp.text, createdAt: now, lang: cp.lang, link: cp.link, ...card, thumb, embed }) };
}
