// Import Cloudinary SDK
import { v2 as cloudinary } from "cloudinary";

// Configure Cloudinary with credentials (preserve CLOUDINARY_URL if individual vars are omitted)
const cloudName = process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_NAME;
const apiKey = process.env.CLOUDINARY_API_KEY;
const apiSecret = process.env.CLOUDINARY_API_SECRET;
if (cloudName && apiKey && apiSecret) {
  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
  });
}

export default cloudinary; // export for use in controllers
