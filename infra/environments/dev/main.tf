module "cluster" {
  source     = "../../modules/cluster"
  name       = var.cluster_name
  node_image = var.node_image
}

module "argocd" {
  source        = "../../modules/argocd"
  chart_version = var.argocd_chart_version
  depends_on    = [module.cluster]
}