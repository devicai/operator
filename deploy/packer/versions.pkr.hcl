packer {
  required_version = ">= 1.11.0"
  required_plugins {
    openstack = {
      version = "= 1.1.4"
      source  = "github.com/hashicorp/openstack"
    }
    hcloud = {
      version = "= 1.7.2"
      source  = "github.com/hetznercloud/hcloud"
    }
  }
}
