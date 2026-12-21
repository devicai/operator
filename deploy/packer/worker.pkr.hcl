# A build selects one destination. Provider credentials stay in the local plugin.
variable "provider" {
  type = string
  validation {
    condition     = contains(["openstack", "hcloud"], var.provider)
    error_message = "Choose openstack or hcloud."
  }
}
variable "cloud" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,38}$", var.cloud))
    error_message = "Use a stable short label for this provider account."
  }
}
variable "region" {
  type = string
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,30}$", var.region))
    error_message = "Supply a region or location."
  }
}
variable "release" {
  type = string
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]{0,38}$", var.release))
    error_message = "Use a short release name."
  }
}
variable "source_image" {
  type = string
}
variable "machine" {
  type = string
}
variable "firewall" {
  type = string
  validation {
    condition     = length(trimspace(var.firewall)) > 0
    error_message = "Supply the SSH-restricted security group or firewall."
  }
}
variable "network" {
  type = string
  validation {
    condition     = var.network == "none" || can(regex("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", var.network))
    error_message = "Supply a network UUID for OpenStack or none for Hetzner."
  }
}
variable "controller_host" {
  type = string
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]+[a-z0-9]$", var.controller_host))
    error_message = "Use the controller DNS name without a scheme or port."
  }
}
variable "controller_ca_pem" {
  type = string
  validation {
    condition     = can(regex("^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----[\r\n]*$", var.controller_ca_pem))
    error_message = "Supply one public PEM certificate only."
  }
}
variable "operator_image" {
  type = string
  validation {
    condition     = can(regex("^([a-z0-9][a-z0-9._:/-]+@)?sha256:[0-9a-f]{64}$", var.operator_image))
    error_message = "Pin an Operator repository digest or supply a full Docker image ID."
  }
}
variable "operator_archive" {
  type    = string
  default = ""
  validation {
    condition     = var.operator_archive == "" ? true : can(regex("^/.+/operator[.]tar$", var.operator_archive)) && fileexists(var.operator_archive)
    error_message = "Use an absolute path to the single, trusted operator.tar Docker export."
  }
}
variable "operator_archive_sha256" {
  type    = string
  default = ""
}
variable "node_image" {
  type = string
  validation {
    condition     = can(regex("^(docker.io/library/)?node@sha256:[0-9a-f]{64}$", var.node_image))
    error_message = "Supply the Node 24 base image by digest."
  }
}
variable "allow_sysfs_names" {
  type    = bool
  default = false
}

locals {
  # Pair a local image ID with one archive. A registry digest needs no export.
  local_image = can(regex("^sha256:", var.operator_image))
  archive     = local.local_image ? [regex("^/.+/operator[.]tar$", var.operator_archive)] : []
  name        = "operator-${var.release}-${lower(var.region)}"
  common = {
    worker            = var.operator_image
    archive_sha256    = local.local_image ? regex("^[a-f0-9]{64}$", var.operator_archive_sha256) : ""
    node              = var.node_image
    host              = var.controller_host
    ca                = var.controller_ca_pem
    allow_sysfs_names = var.allow_sysfs_names
  }
}

source "openstack" "worker" {
  region           = var.region
  source_image     = var.source_image
  flavor           = var.machine
  networks         = [regex("^[0-9a-f-]{36}$", var.network)]
  security_groups  = [var.firewall]
  ssh_username     = "ubuntu"
  ssh_timeout      = "10m"
  image_name       = local.name
  image_visibility = "private"
}
source "hcloud" "worker" {
  location      = var.region
  image         = var.source_image
  server_type   = var.machine
  firewalls     = [var.firewall]
  ssh_username  = "root"
  ssh_timeout   = "10m"
  snapshot_name = local.name
}

build {
  sources = var.provider == "openstack" ? ["source.openstack.worker"] : ["source.hcloud.worker"]

  provisioner "shell" {
    inline = [
      "cloud-init status --wait",
      "mkdir -m 700 /tmp/operator-image"
    ]
  }
  provisioner "file" {
    sources = concat([
      "${path.root}/../openstack/10-application.conf",
      "${path.root}/../openstack/operator-enroll",
      "${path.root}/../openstack/operator-worker.service",
      "${path.root}/../openstack/template.json",
      "${path.root}/../openstack/verify-sandbox",
      "${path.root}/install.sh"
    ], local.archive)
    destination = "/tmp/operator-image/"
  }
  provisioner "file" {
    content     = jsonencode(local.common)
    destination = "/tmp/operator-image/profile.json"
  }
  provisioner "shell" {
    inline = ["if [ \"$(id -u)\" = 0 ]; then bash /tmp/operator-image/install.sh; else sudo -n bash /tmp/operator-image/install.sh; fi"]
  }
  post-processor "manifest" {
    output = "worker-manifest.json"
    custom_data = {
      cloud             = var.cloud
      controller        = sha256(join("|", [var.controller_host, trimspace(var.controller_ca_pem)]))
      provider          = var.provider
      region            = var.region
      release           = var.release
      worker            = var.operator_image
      node              = var.node_image
      allow_sysfs_names = var.allow_sysfs_names ? "true" : "false"
    }
  }
}
