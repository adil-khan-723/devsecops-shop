# DEMO (P2.7): an S3 bucket with none of our usual protections (no encryption
# setting, no public access block, no versioning, no logging). checkov must catch it.
resource "aws_s3_bucket" "demo" {
  bucket = "devsecops-shop-demo-uploads"
}
